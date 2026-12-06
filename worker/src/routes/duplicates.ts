/**
 * Duplicate book detection and merging (admin only).
 *
 *   GET  /api/duplicates?mode=strict|balanced|aggressive
 *   POST /api/duplicates/merge    { keepId, mergeIds[], deleteFiles? }
 *   POST /api/duplicates/dismiss  { groupKey }
 *
 * Detection never parses files: it groups books by cheap SQL keys (file hash,
 * normalized ISBN, or title + first author). Merging moves all dependent rows
 * onto the kept book inside ordered D1 batches, and only deletes R2 objects
 * after the database has committed.
 */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, BookListRow, ProgressRow, TagDto } from "../types";
import {
  cleanupObjects,
  loadTagsForBooks,
  mapBookSummary,
  parseBookAuthors,
  requireBookRow,
} from "../lib/books";
import { randomUuid } from "../lib/crypto";
import { chunk, ID_CHUNK, placeholders, runBatched } from "../lib/d1-batch";
import { ApiError } from "../lib/errors";
import { noContent, ok } from "../lib/response";
import { readJson, readQuery } from "../lib/validation";
import { requireAdmin, requireAuth, resolveSession } from "../middleware/auth";

const modeSchema = z.enum(["strict", "balanced", "aggressive"]);
type Mode = z.infer<typeof modeSchema>;

const duplicatesQuerySchema = z.object({ mode: modeSchema.optional() });

const mergeSchema = z
  .object({
    keepId: z.string().uuid("keepId must be a valid UUID."),
    mergeIds: z.array(z.string().uuid()).min(1).max(50),
    deleteFiles: z.boolean().optional(),
  })
  .strict();

const dismissSchema = z
  .object({ groupKey: z.string().trim().min(1).max(2000) })
  .strict();

/** SQL expression that produces the grouping key for a detection mode. */
function keyExpression(mode: Mode): string {
  switch (mode) {
    case "strict":
      return "b.file_hash";
    case "balanced":
      return "replace(replace(lower(b.isbn), '-', ''), ' ', '')";
    case "aggressive":
      // Titles are pre-normalized; the first author comes from the JSON array.
      return "lower(trim(b.title)) || char(31) || lower(trim(coalesce(json_extract(b.authors, '$[0]'), '')))";
  }
}

/** Filters out rows whose key would be NULL/blank for the given mode. */
function matchClause(mode: Mode): string {
  switch (mode) {
    case "strict":
      return "b.file_hash IS NOT NULL";
    case "balanced":
      return "b.isbn IS NOT NULL AND length(replace(replace(lower(b.isbn), '-', ''), ' ', '')) > 0";
    case "aggressive":
      return "length(trim(b.title)) > 0";
  }
}

function reasonsFor(mode: Mode): string[] {
  switch (mode) {
    case "strict":
      return ["Same SHA-256 file hash"];
    case "balanced":
      return ["Same normalized ISBN"];
    case "aggressive":
      return ["Same title", "Same first author"];
  }
}

interface DuplicateGroupDto {
  key: string;
  mode: Mode;
  reasons: string[];
  books: ReturnType<typeof mapBookSummary>[];
}

export const duplicateRoutes = new Hono<AppEnv>();
duplicateRoutes.use("*", resolveSession, requireAuth, requireAdmin);

/* ------------------------------------------------------------------------- */
/* Detection                                                                 */
/* ------------------------------------------------------------------------- */

duplicateRoutes.get("/", async (c) => {
  const user = c.get("user");
  const { mode = "strict" } = readQuery<{ mode?: Mode }>(c, duplicatesQuerySchema);
  const keyExpr = keyExpression(mode);
  const match = matchClause(mode);

  const groups = await c.env.DB.prepare(
    `SELECT ${keyExpr} AS group_key, COUNT(*) AS cnt
       FROM books b
      WHERE ${match}
        AND ${keyExpr} NOT IN (
          SELECT group_key FROM duplicate_dismissals WHERE user_id = ?
        )
      GROUP BY group_key
     HAVING COUNT(*) > 1
      ORDER BY cnt DESC, group_key ASC
      LIMIT 50`,
  )
    .bind(user.id)
    .all<{ group_key: string; cnt: number }>();

  const keys = groups.results.map((group) => group.group_key);
  if (keys.length === 0) return ok(c, []);

  const rows = await c.env.DB.prepare(
    `SELECT b.*,
            ${keyExpr} AS group_key,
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
      WHERE ${keyExpr} IN (${placeholders(keys.length)})
      ORDER BY b.title COLLATE NOCASE`,
  )
    .bind(user.id, ...keys)
    .all<BookListRow & { group_key: string }>();

  // A single duplicate group can hold more books than D1 allows bound
  // parameters, so load tags per id chunk and merge the maps.
  const tags = new Map<string, TagDto[]>();
  for (const part of chunk(rows.results.map((row) => row.id), ID_CHUNK)) {
    const partTags = await loadTagsForBooks(c.env, part);
    for (const [bookId, list] of partTags) tags.set(bookId, list);
  }

  const byKey = new Map<string, Array<BookListRow & { group_key: string }>>();
  for (const row of rows.results) {
    const list = byKey.get(row.group_key) ?? [];
    list.push(row);
    byKey.set(row.group_key, list);
  }

  const data: DuplicateGroupDto[] = [];
  for (const key of keys) {
    const groupRows = byKey.get(key);
    if (!groupRows || groupRows.length < 2) continue;
    data.push({
      key,
      mode,
      reasons: reasonsFor(mode),
      books: groupRows.map((row) =>
        mapBookSummary(row, tags.get(row.id) ?? [], true),
      ),
    });
  }

  return ok(c, data);
});

/* ------------------------------------------------------------------------- */
/* Merge                                                                     */
/* ------------------------------------------------------------------------- */

duplicateRoutes.post("/merge", async (c) => {
  const body = await readJson<z.infer<typeof mergeSchema>>(c, mergeSchema);
  const keepId = body.keepId;
  const mergeIds = [...new Set(body.mergeIds)].filter((id) => id !== keepId);

  if (mergeIds.length === 0) {
    throw new ApiError(422, "VALIDATION_ERROR", "One or more fields are invalid.", [
      { field: "mergeIds", message: "At least one distinct book id is required." },
    ]);
  }

  const keep = await requireBookRow(c.env, keepId);

  const mergedRows = await c.env.DB.prepare(
    `SELECT id, authors, file_r2_key, cover_r2_key FROM books
      WHERE id IN (${placeholders(mergeIds.length)})`,
  )
    .bind(...mergeIds)
    .all<{
      id: string;
      authors: string;
      file_r2_key: string;
      cover_r2_key: string | null;
    }>();

  const existingMergeIds = mergedRows.results.map((row) => row.id);
  if (existingMergeIds.length === 0) {
    return ok(c, { keptId: keepId, mergedCount: 0 });
  }

  const now = Date.now();
  const statements: D1PreparedStatement[] = [];

  for (const part of chunk(existingMergeIds, ID_CHUNK)) {
    const inList = placeholders(part.length);

    // Annotations have no uniqueness constraint — a plain reparent suffices.
    statements.push(
      c.env.DB.prepare(
        `UPDATE annotations SET book_id = ? WHERE book_id IN (${inList})`,
      ).bind(keepId, ...part),
    );

    // Bookmarks are unique on (user, book, location): copy, ignoring clashes.
    statements.push(
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO bookmarks
           (id, user_id, book_id, location, location_type, page, label, note, color, created_at, updated_at)
         SELECT id, user_id, ?, location, location_type, page, label, note, color, created_at, updated_at
           FROM bookmarks WHERE book_id IN (${inList})`,
      ).bind(keepId, ...part),
      c.env.DB.prepare(
        `DELETE FROM bookmarks WHERE book_id IN (${inList})`,
      ).bind(...part),
    );

    // Tags: PK (book_id, tag_id) — copy, ignoring already-linked tags.
    statements.push(
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO book_tags (book_id, tag_id, created_at)
         SELECT ?, tag_id, created_at FROM book_tags WHERE book_id IN (${inList})`,
      ).bind(keepId, ...part),
      c.env.DB.prepare(
        `DELETE FROM book_tags WHERE book_id IN (${inList})`,
      ).bind(...part),
    );

    // Shelves: PK (book_id, shelf_id) — copy, ignoring already-shelved books.
    statements.push(
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO book_shelves (book_id, shelf_id, position, added_at)
         SELECT ?, shelf_id, position, added_at FROM book_shelves WHERE book_id IN (${inList})`,
      ).bind(keepId, ...part),
      c.env.DB.prepare(
        `DELETE FROM book_shelves WHERE book_id IN (${inList})`,
      ).bind(...part),
    );

    // Reading sessions are append-only history — reparent in place.
    statements.push(
      c.env.DB.prepare(
        `UPDATE reading_sessions SET book_id = ? WHERE book_id IN (${inList})`,
      ).bind(keepId, ...part),
    );
  }

  // Progress: keep the highest percentage per user, then rewrite under keepId.
  const allIds = [keepId, ...existingMergeIds];
  const progressRows = await c.env.DB.prepare(
    `SELECT * FROM reading_progress
      WHERE book_id IN (${placeholders(allIds.length)})`,
  )
    .bind(...allIds)
    .all<ProgressRow>();

  const winners = new Map<string, ProgressRow>();
  for (const row of progressRows.results) {
    const current = winners.get(row.user_id);
    if (
      !current ||
      row.percentage > current.percentage ||
      (row.percentage === current.percentage &&
        (row.last_read_at ?? 0) > (current.last_read_at ?? 0))
    ) {
      winners.set(row.user_id, row);
    }
  }

  for (const part of chunk(allIds, ID_CHUNK)) {
    statements.push(
      c.env.DB.prepare(
        `DELETE FROM reading_progress WHERE book_id IN (${placeholders(part.length)})`,
      ).bind(...part),
    );
  }
  for (const row of winners.values()) {
    statements.push(
      c.env.DB.prepare(
        `INSERT OR REPLACE INTO reading_progress
           (user_id, book_id, location, location_type, page, percentage, device, client_updated_at, last_read_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        row.user_id,
        keepId,
        row.location,
        row.location_type,
        row.page,
        row.percentage,
        row.device,
        row.client_updated_at,
        row.last_read_at,
        row.updated_at,
      ),
    );
  }

  // Union the authors arrays (keepId's order first, then merged extras).
  const seenAuthors = new Set<string>();
  const authors: string[] = [];
  const addAuthor = (name: string) => {
    const key = name.toLowerCase();
    if (seenAuthors.has(key)) return;
    seenAuthors.add(key);
    authors.push(name);
  };
  for (const name of parseBookAuthors(keep.authors)) addAuthor(name);
  for (const row of mergedRows.results) {
    for (const name of parseBookAuthors(row.authors)) addAuthor(name);
  }
  statements.push(
    c.env.DB.prepare("UPDATE books SET authors = ?, updated_at = ? WHERE id = ?").bind(
      JSON.stringify(authors),
      now,
      keepId,
    ),
  );

  // Finally drop the merged book rows (dependents are already reparented).
  for (const part of chunk(existingMergeIds, ID_CHUNK)) {
    statements.push(
      c.env.DB.prepare(
        `DELETE FROM books WHERE id IN (${placeholders(part.length)})`,
      ).bind(...part),
    );
  }

  await runBatched(c.env, statements);

  const mergedCount = existingMergeIds.length;

  // R2 cleanup only after the database has committed, and only on request.
  if (body.deleteFiles === true) {
    const keys: string[] = [];
    for (const row of mergedRows.results) {
      keys.push(row.file_r2_key);
      if (row.cover_r2_key) keys.push(row.cover_r2_key);
    }
    await cleanupObjects(c.env, keys);
  }

  return ok(c, { keptId: keepId, mergedCount });
});

/* ------------------------------------------------------------------------- */
/* Dismiss                                                                   */
/* ------------------------------------------------------------------------- */

duplicateRoutes.post("/dismiss", async (c) => {
  const user = c.get("user");
  const body = await readJson<z.infer<typeof dismissSchema>>(c, dismissSchema);

  await c.env.DB.prepare(
    "INSERT OR IGNORE INTO duplicate_dismissals (id, user_id, group_key) VALUES (?, ?, ?)",
  )
    .bind(randomUuid(), user.id, body.groupKey)
    .run();

  return noContent(c);
});
