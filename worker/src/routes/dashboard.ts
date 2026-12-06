/**
 * Home dashboard aggregate.
 *
 *   GET /api/dashboard — continue reading, recently added, discover, libraries,
 *                        library stats and the user's scroller layout.
 *
 * Shapes are intentionally stable so later phases (e.g. magic shelves) can add
 * rows without breaking existing clients.
 */

import { Hono } from "hono";
import type { AppEnv, BookFormat, BookListRow, Env } from "../types";
import {
  loadTagsForBooks,
  listBooks,
  mapBookSummary,
} from "../lib/books";
import {
  normalizeDashboardLayout,
} from "../lib/settings";
import {
  computeStreaks,
  daysInMonth,
  loadReadingDays,
  todayKey,
} from "../lib/stats";
import { requireAuth, resolveSession } from "../middleware/auth";
import { loadContinueReading } from "./reading";

/** Maximum cover thumbnails shown on a library card (2×2 grid). */
const LIBRARY_COVER_LIMIT = 4;

export const dashboardRoutes = new Hono<AppEnv>();

dashboardRoutes.use("*", resolveSession, requireAuth);

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

interface DashboardLibraryRow {
  id: string;
  parent_id: string | null;
  name: string;
  icon: string | null;
  position: number;
  book_count: number;
}

interface DashboardLibraryDto {
  id: string;
  name: string;
  icon: string | null;
  parentId: string | null;
  bookCount: number;
  totalBookCount: number;
  coverUrls: string[];
}

async function mapBookRows(
  env: Env,
  rows: readonly BookListRow[],
  includeProgress: boolean,
) {
  const tags = await loadTagsForBooks(
    env,
    rows.map((row) => row.id),
  );
  return rows.map((row) =>
    mapBookSummary(row, tags.get(row.id) ?? [], includeProgress),
  );
}

/** Read the stored dashboard layout, falling back to sensible defaults. */
async function loadDashboardLayout(env: Env, userId: string) {
  const row = await env.DB.prepare(
    "SELECT ui_settings FROM user_preferences WHERE user_id = ?",
  )
    .bind(userId)
    .first<{ ui_settings: string }>();
  if (!row) return normalizeDashboardLayout(undefined);

  try {
    const parsed = JSON.parse(row.ui_settings) as { dashboard?: unknown };
    return normalizeDashboardLayout(parsed.dashboard);
  } catch {
    return normalizeDashboardLayout(undefined);
  }
}

/** Libraries (top-level and direct children) with rolled-up counts + covers. */
async function loadDashboardLibraries(
  env: Env,
): Promise<DashboardLibraryDto[]> {
  const libraryRows = await env.DB.prepare(
    `SELECT l.id, l.parent_id, l.name, l.icon, l.position,
            (SELECT COUNT(*) FROM books b WHERE b.library_id = l.id) AS book_count
       FROM libraries l
      ORDER BY l.position, l.created_at`,
  ).all<DashboardLibraryRow>();

  if (libraryRows.results.length === 0) return [];

  // Up to four cover ids per library, newest first (window function keeps it to
  // a single query regardless of library count).
  const coverRows = await env.DB.prepare(
    `SELECT library_id, id, rn FROM (
       SELECT b.library_id AS library_id,
              b.id          AS id,
              ROW_NUMBER() OVER (
                PARTITION BY b.library_id ORDER BY b.created_at DESC
              ) AS rn
         FROM books b
        WHERE b.cover_r2_key IS NOT NULL AND b.library_id IS NOT NULL
     )
     WHERE rn <= ?
     ORDER BY library_id, rn`,
  )
    .bind(LIBRARY_COVER_LIMIT)
    .all<{ library_id: string; id: string; rn: number }>();

  const coversByLibrary = new Map<string, string[]>();
  for (const row of coverRows.results) {
    const list = coversByLibrary.get(row.library_id) ?? [];
    if (list.length < LIBRARY_COVER_LIMIT) {
      list.push(`/api/books/${row.id}/cover`);
    }
    coversByLibrary.set(row.library_id, list);
  }

  // Roll direct child counts into their parent's total (depth is capped at 1).
  const totals = new Map<string, number>();
  for (const row of libraryRows.results) totals.set(row.id, row.book_count);
  const childrenByParent = new Map<string, string[]>();
  for (const row of libraryRows.results) {
    if (!row.parent_id) continue;
    totals.set(
      row.parent_id,
      (totals.get(row.parent_id) ?? 0) + row.book_count,
    );
    const children = childrenByParent.get(row.parent_id) ?? [];
    children.push(row.id);
    childrenByParent.set(row.parent_id, children);
  }

  return libraryRows.results.map((row) => {
    const coverUrls = [...(coversByLibrary.get(row.id) ?? [])];
    for (const childId of childrenByParent.get(row.id) ?? []) {
      for (const url of coversByLibrary.get(childId) ?? []) {
        if (coverUrls.length >= LIBRARY_COVER_LIMIT) break;
        coverUrls.push(url);
      }
    }
    return {
      id: row.id,
      name: row.name,
      icon: row.icon,
      parentId: row.parent_id,
      bookCount: row.book_count,
      totalBookCount: totals.get(row.id) ?? row.book_count,
      coverUrls: coverUrls.slice(0, LIBRARY_COVER_LIMIT),
    };
  });
}

/* ------------------------------------------------------------------------- */
/* Routes                                                                    */
/* ------------------------------------------------------------------------- */

dashboardRoutes.get("/", async (c) => {
  const user = c.get("user");
  const now = Date.now();
  const tzOffset = 0; // The dashboard has no tz parameter; use UTC.

  const continueReadingPromise = loadContinueReading(c.env, user.id, 12);

  const recentPromise = listBooks(c.env, user.id, {
    sort: "added",
    order: "desc",
    page: 1,
    perPage: 12,
    includeProgress: true,
  });

  const discoverPromise = c.env.DB.prepare(
    `SELECT b.*,
            p.user_id       AS progress_user_id,
            p.location      AS progress_location,
            p.location_type AS progress_location_type,
            p.page          AS progress_page,
            p.percentage    AS progress_percentage,
            p.device        AS progress_device,
            p.last_read_at  AS progress_last_read_at,
            p.updated_at    AS progress_updated_at
       FROM books b
       LEFT JOIN reading_progress p ON p.book_id = b.id AND p.user_id = ?
      WHERE p.user_id IS NULL OR p.percentage < 99.5
      ORDER BY (p.last_read_at IS NOT NULL), random()
      LIMIT 12`,
  )
    .bind(user.id)
    .all<BookListRow>();

  const statsPromise = c.env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM books) AS total_books,
       (SELECT COUNT(*) FROM reading_progress
          WHERE user_id = ? AND percentage > 0 AND percentage < 99.5) AS in_progress,
       (SELECT COUNT(*) FROM reading_progress
          WHERE user_id = ? AND percentage >= 99.5) AS finished,
       (SELECT COUNT(*) FROM reading_progress
          WHERE user_id = ? AND percentage >= 99.5 AND last_read_at >= ?) AS finished_this_year`,
  )
    .bind(user.id, user.id, user.id, Date.UTC(new Date(now).getUTCFullYear(), 0, 1))
    .first<{
      total_books: number;
      in_progress: number;
      finished: number;
      finished_this_year: number;
    }>();

  const formatsPromise = c.env.DB.prepare(
    "SELECT format, COUNT(*) AS count FROM books GROUP BY format",
  ).all<{ format: BookFormat; count: number }>();

  const librariesPromise = loadDashboardLibraries(c.env);
  const layoutPromise = loadDashboardLayout(c.env, user.id);
  const daysPromise = loadReadingDays(c.env, user.id, tzOffset);

  const [
    continueReading,
    recentBooks,
    discoverResult,
    counts,
    formats,
    libraries,
    layout,
    days,
  ] = await Promise.all([
    continueReadingPromise,
    recentPromise,
    discoverPromise,
    statsPromise,
    formatsPromise,
    librariesPromise,
    layoutPromise,
    daysPromise,
  ]);

  const [recentlyAdded, discover] = await Promise.all([
    mapBookRows(c.env, recentBooks.rows, true),
    mapBookRows(c.env, discoverResult.results, true),
  ]);

  const today = todayKey(tzOffset, now);
  const streaks = computeStreaks(days, today);

  return c.json(
    {
      data: {
        continueReading,
        recentlyAdded,
        discover,
        libraries,
        stats: {
          totalBooks: counts?.total_books ?? 0,
          inProgress: counts?.in_progress ?? 0,
          finished: counts?.finished ?? 0,
          finishedThisYear: counts?.finished_this_year ?? 0,
          byFormat: formats.results.map((row) => ({
            format: row.format,
            count: row.count,
          })),
          readingDaysThisMonth: daysInMonth(days, today),
          currentStreakDays: streaks.currentStreakDays,
        },
        layout,
      },
    },
    200,
  );
});
