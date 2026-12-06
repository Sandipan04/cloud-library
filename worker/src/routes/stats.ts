/**
 * Reading statistics.
 *
 *   GET /api/stats?range=30d&tzOffset=0
 *
 * `range` is one of `7d`, `30d`, `90d`, `1y`, `all` (default `30d`). The window
 * applies to reading-time totals and the per-day chart; all-time book counts and
 * streaks are always computed over the full history. `tzOffset` is the client's
 * offset in minutes, applied exactly like
 * `date(started_at/1000 + tzOffset*60, 'unixepoch')`.
 */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, BookFormat } from "../types";
import {
  computeStreaks,
  DAY_MS,
  dateFromDayNumber,
  dayNumber,
  loadReadingDays,
  loadSessionDayStats,
  localDayStartMs,
  todayKey,
} from "../lib/stats";
import { readQuery } from "../lib/validation";
import { requireAuth, resolveSession } from "../middleware/auth";

const statsQuerySchema = z.object({
  range: z.enum(["7d", "30d", "90d", "1y", "all"]).optional(),
  tzOffset: z.coerce.number().int().min(-840).max(840).optional(),
});

type StatsRange = NonNullable<z.infer<typeof statsQuerySchema>["range"]>;

const RANGE_DAYS: Record<Exclude<StatsRange, "all">, number> = {
  "7d": 7,
  "30d": 30,
  "90d": 90,
  "1y": 365,
};

export const statsRoutes = new Hono<AppEnv>();

statsRoutes.use("*", resolveSession, requireAuth);

statsRoutes.get("/", async (c) => {
  const user = c.get("user");
  const query = readQuery<z.infer<typeof statsQuerySchema>>(c, statsQuerySchema);

  const now = Date.now();
  const tzOffset = query.tzOffset ?? 0;
  const range: StatsRange = query.range ?? "30d";
  const today = todayKey(tzOffset, now);
  const windowDays = range === "all" ? null : RANGE_DAYS[range];
  const sinceMs =
    windowDays === null
      ? null
      : localDayStartMs(today, tzOffset) - (windowDays - 1) * DAY_MS;

  const yearStart = localDayStartMs(`${today.slice(0, 4)}-01-01`, tzOffset);

  const [sessionDays, counts, formatRows, libraryRows, statusRow, days] =
    await Promise.all([
      loadSessionDayStats(c.env, user.id, tzOffset, sinceMs),
      c.env.DB.prepare(
        `SELECT
           (SELECT COUNT(*) FROM books) AS total_books,
           (SELECT COUNT(*) FROM reading_progress
              WHERE user_id = ? AND percentage > 0 AND percentage < 99.5) AS in_progress,
           (SELECT COUNT(*) FROM reading_progress
              WHERE user_id = ? AND percentage >= 99.5) AS finished,
           (SELECT COUNT(*) FROM reading_progress
              WHERE user_id = ? AND percentage >= 99.5 AND last_read_at >= ?) AS finished_this_year`,
      )
        .bind(user.id, user.id, user.id, yearStart)
        .first<{
          total_books: number;
          in_progress: number;
          finished: number;
          finished_this_year: number;
        }>(),
      c.env.DB.prepare(
        "SELECT format, COUNT(*) AS count FROM books GROUP BY format",
      ).all<{ format: BookFormat; count: number }>(),
      c.env.DB.prepare(
        `SELECT l.id AS libraryId, l.name AS name,
                (SELECT COUNT(*) FROM books b WHERE b.library_id = l.id) AS count
           FROM libraries l
          ORDER BY l.position, l.created_at`,
      ).all<{ libraryId: string; name: string; count: number }>(),
      c.env.DB.prepare(
        `SELECT
           SUM(CASE WHEN p.user_id IS NULL OR p.percentage <= 0 THEN 1 ELSE 0 END) AS unread,
           SUM(CASE WHEN p.percentage > 0 AND p.percentage < 99.5 THEN 1 ELSE 0 END) AS in_progress,
           SUM(CASE WHEN p.percentage >= 99.5 THEN 1 ELSE 0 END) AS finished
         FROM books b
         LEFT JOIN reading_progress p ON p.book_id = b.id AND p.user_id = ?`,
      )
        .bind(user.id)
        .first<{ unread: number | null; in_progress: number | null; finished: number | null }>(),
      loadReadingDays(c.env, user.id, tzOffset),
    ]);

  const sessionsCount = sessionDays.reduce((sum, day) => sum + day.sessions, 0);
  const minutesRead = sessionDays.reduce((sum, day) => sum + day.minutes, 0);

  // Fill zero-days for bounded ranges so the chart has a continuous axis. For
  // `all`, only days that actually have sessions are returned.
  const sessionsPerDay =
    windowDays === null
      ? sessionDays
      : Array.from({ length: windowDays }, (_, index) => {
          const day = dayNumber(today) - (windowDays - 1) + index;
          const date = dateFromDayNumber(day);
          const match = sessionDays.find((entry) => entry.date === date);
          return { date, minutes: match?.minutes ?? 0, sessions: match?.sessions ?? 0 };
        });

  const streaks = computeStreaks(days, today);

  return c.json(
    {
      data: {
        totals: {
          totalBooks: counts?.total_books ?? 0,
          inProgress: counts?.in_progress ?? 0,
          finished: counts?.finished ?? 0,
          finishedThisYear: counts?.finished_this_year ?? 0,
          minutesRead,
          sessionsCount,
          currentStreakDays: streaks.currentStreakDays,
          longestStreakDays: streaks.longestStreakDays,
        },
        byFormat: formatRows.results.map((row) => ({
          format: row.format,
          count: row.count,
        })),
        byLibrary: libraryRows.results,
        byStatus: [
          { status: "unread" as const, count: statusRow?.unread ?? 0 },
          { status: "in_progress" as const, count: statusRow?.in_progress ?? 0 },
          { status: "finished" as const, count: statusRow?.finished ?? 0 },
        ],
        sessionsPerDay,
      },
    },
    200,
  );
});
