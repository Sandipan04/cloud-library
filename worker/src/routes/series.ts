/**
 * Series browser.
 *
 *   GET /api/series — one row per non-null `books.series` value with counts,
 *                     up to three cover ids and the user's "Read Next" book.
 *
 * Series are not a first-class table: they are derived from books. All progress
 * is scoped to the caller, so "finished" means their own reading progress.
 */

import { Hono } from "hono";
import type { AppEnv, SeriesSummaryDto } from "../types";
import { requireAuth, resolveSession } from "../middleware/auth";

/** A book counts as finished once progress reaches this percentage. */
const FINISHED_PERCENTAGE = 99.5;
/** Maximum stacked covers shown on a series card. */
const SERIES_COVER_LIMIT = 3;

interface SeriesCountRow {
  name: string;
  count: number;
  read_count: number | null;
}

interface SeriesBookRow {
  series: string;
  id: string;
  rn: number;
}

export const seriesRoutes = new Hono<AppEnv>();

seriesRoutes.use("*", resolveSession, requireAuth);

seriesRoutes.get("/", async (c) => {
  const user = c.get("user");

  // The same ordering powers both the cover stack and "Read Next": series_index
  // ascending with NULLs last, ties broken by title (then creation time).
  const seriesBookOrder =
    "ORDER BY (b.series_index IS NULL) ASC, b.series_index ASC, b.title COLLATE NOCASE ASC, b.created_at ASC";

  const [counts, covers, nextBooks] = await Promise.all([
    c.env.DB.prepare(
      `SELECT b.series AS name,
              COUNT(*) AS count,
              SUM(CASE WHEN p.percentage >= ? THEN 1 ELSE 0 END) AS read_count
         FROM books b
         LEFT JOIN reading_progress p
                ON p.book_id = b.id AND p.user_id = ?
        WHERE b.series IS NOT NULL AND length(trim(b.series)) > 0
        GROUP BY b.series
        ORDER BY b.series COLLATE NOCASE`,
    )
      .bind(FINISHED_PERCENTAGE, user.id)
      .all<SeriesCountRow>(),

    c.env.DB.prepare(
      `SELECT series, id, rn FROM (
         SELECT b.series AS series,
                b.id     AS id,
                ROW_NUMBER() OVER (
                  PARTITION BY b.series ${seriesBookOrder}
                ) AS rn
           FROM books b
          WHERE b.series IS NOT NULL AND length(trim(b.series)) > 0
       )
       WHERE rn <= ?
       ORDER BY series COLLATE NOCASE, rn`,
    )
      .bind(SERIES_COVER_LIMIT)
      .all<SeriesBookRow>(),

    c.env.DB.prepare(
      `SELECT series, id FROM (
         SELECT b.series AS series,
                b.id     AS id,
                ROW_NUMBER() OVER (
                  PARTITION BY b.series ${seriesBookOrder}
                ) AS rn
           FROM books b
           LEFT JOIN reading_progress p
                  ON p.book_id = b.id AND p.user_id = ?
          WHERE b.series IS NOT NULL AND length(trim(b.series)) > 0
            AND (p.percentage IS NULL OR p.percentage < ?)
       )
       WHERE rn = 1`,
    )
      .bind(user.id, FINISHED_PERCENTAGE)
      .all<{ series: string; id: string }>(),
  ]);

  const coversBySeries = new Map<string, string[]>();
  for (const row of covers.results) {
    const list = coversBySeries.get(row.series) ?? [];
    list.push(row.id);
    coversBySeries.set(row.series, list);
  }

  const nextBySeries = new Map<string, string>();
  for (const row of nextBooks.results) {
    nextBySeries.set(row.series, row.id);
  }

  const data: SeriesSummaryDto[] = counts.results.map((row) => ({
    name: row.name,
    count: row.count,
    readCount: row.read_count ?? 0,
    coverBookIds: coversBySeries.get(row.name) ?? [],
    nextBookId: nextBySeries.get(row.name) ?? null,
  }));

  return c.json({ data }, 200);
});
