/**
 * Reading-day aggregation helpers shared by the dashboard and stats routes.
 *
 * Sessions store timestamps in epoch milliseconds. Calendar grouping is done in
 * the caller's timezone by adding `tzOffsetMinutes` (as supplied by the client)
 * before taking the UTC date, e.g. `date(started_at/1000 + tzOffset*60, 'unixepoch')`.
 */

import type { Env } from "../types";

export const DAY_MS = 86_400_000;

/** Local calendar day (`YYYY-MM-DD`) for an epoch-ms instant. */
export function dayKey(ms: number, tzOffsetMinutes: number): string {
  return new Date(ms + tzOffsetMinutes * 60_000).toISOString().slice(0, 10);
}

/** Epoch-day number for a `YYYY-MM-DD` calendar date. */
export function dayNumber(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

/** `YYYY-MM-DD` for an epoch-day number. */
export function dateFromDayNumber(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** Local start-of-day instant (epoch ms) for a calendar date. */
export function localDayStartMs(day: string, tzOffsetMinutes: number): number {
  return Date.parse(`${day}T00:00:00Z`) - tzOffsetMinutes * 60_000;
}

/** Today's calendar date in the caller's timezone. */
export function todayKey(tzOffsetMinutes: number, now = Date.now()): string {
  return dayKey(now, tzOffsetMinutes);
}

export interface DayStats {
  date: string;
  minutes: number;
  sessions: number;
}

/**
 * Per-day session totals, grouped in the caller's timezone.
 * `sinceMs` limits the window (inclusive); pass `null` for all time.
 */
export async function loadSessionDayStats(
  env: Env,
  userId: string,
  tzOffsetMinutes: number,
  sinceMs: number | null,
): Promise<DayStats[]> {
  const rangeClause = sinceMs === null ? "" : " AND started_at >= ?";
  const params: Array<string | number> = [tzOffsetMinutes, userId];
  if (sinceMs !== null) params.push(sinceMs);

  const rows = await env.DB.prepare(
    `SELECT date(started_at / 1000 + ? * 60, 'unixepoch') AS date,
            SUM(duration_ms) AS duration_ms,
            COUNT(*) AS sessions
       FROM reading_sessions
      WHERE user_id = ?${rangeClause}
      GROUP BY date
      ORDER BY date ASC`,
  )
    .bind(...params)
    .all<{ date: string; duration_ms: number; sessions: number }>();

  return rows.results.map((row) => ({
    date: row.date,
    minutes: Math.round((row.duration_ms ?? 0) / 60_000),
    sessions: row.sessions,
  }));
}

/**
 * Distinct calendar days on which the user read.
 *
 * Uses `reading_sessions` when available; otherwise falls back to the distinct
 * `reading_progress.last_read_at` days so streaks work before session tracking
 * has recorded anything.
 */
export async function loadReadingDays(
  env: Env,
  userId: string,
  tzOffsetMinutes: number,
): Promise<string[]> {
  const countRow = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM reading_sessions WHERE user_id = ?",
  )
    .bind(userId)
    .first<{ total: number }>();

  if ((countRow?.total ?? 0) > 0) {
    const rows = await env.DB.prepare(
      `SELECT DISTINCT date(started_at / 1000 + ? * 60, 'unixepoch') AS date
         FROM reading_sessions
        WHERE user_id = ?
        ORDER BY date ASC`,
    )
      .bind(tzOffsetMinutes, userId)
      .all<{ date: string }>();
    return rows.results.map((row) => row.date);
  }

  const progressRows = await env.DB.prepare(
    `SELECT DISTINCT date(last_read_at / 1000 + ? * 60, 'unixepoch') AS date
       FROM reading_progress
      WHERE user_id = ?
      ORDER BY date ASC`,
  )
    .bind(tzOffsetMinutes, userId)
    .all<{ date: string }>();
  return progressRows.results.map((row) => row.date);
}

export interface StreakSummary {
  currentStreakDays: number;
  longestStreakDays: number;
}

/**
 * Current and longest consecutive-day streaks.
 *
 * `days` are `YYYY-MM-DD` strings (duplicates and any order accepted). A streak
 * that ends yesterday is still "current" until the end of today so a user did
 * not lose their streak merely by opening the app before reading.
 */
export function computeStreaks(
  days: readonly string[],
  today: string,
): StreakSummary {
  const numbers = [...new Set(days.map((day) => dayNumber(day)))].sort(
    (a, b) => a - b,
  );
  if (numbers.length === 0) {
    return { currentStreakDays: 0, longestStreakDays: 0 };
  }

  let longest = 1;
  let run = 1;
  for (let i = 1; i < numbers.length; i++) {
    run = numbers[i] === numbers[i - 1] + 1 ? run + 1 : 1;
    if (run > longest) longest = run;
  }

  const present = new Set(numbers);
  let cursor = dayNumber(today);
  if (!present.has(cursor)) cursor -= 1;
  let current = 0;
  while (present.has(cursor)) {
    current += 1;
    cursor -= 1;
  }

  return { currentStreakDays: current, longestStreakDays: longest };
}

/** Number of distinct reading days within the same calendar month as `today`. */
export function daysInMonth(days: readonly string[], today: string): number {
  const prefix = today.slice(0, 7);
  return days.filter((day) => day.startsWith(prefix)).length;
}
