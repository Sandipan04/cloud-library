/**
 * Unified notebook feed.
 *
 *   GET /api/notebook
 *
 * Returns the caller's highlights, notes and bookmarks as one reverse-chronological,
 * cursor-paginated list. The three sources are merged with `UNION ALL` and joined
 * to `books` for display metadata. All values are bound parameters.
 */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, NotebookItemDto } from "../types";
import { parseBookAuthors } from "../lib/books";
import { ApiError } from "../lib/errors";
import { iso } from "../lib/response";
import { escapeLike, readQuery } from "../lib/validation";
import { requireAuth, resolveSession } from "../middleware/auth";

type NotebookType = "highlight" | "note" | "bookmark";

interface NotebookRow {
  type: NotebookType;
  id: string;
  book_id: string;
  book_title: string;
  book_authors: string;
  location: string;
  location_type: "page" | "cfi";
  page: number | null;
  text: string | null;
  note: string | null;
  color: string | null;
  created_at: number;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const notebookQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  type: z.enum(["highlight", "note", "bookmark"]).optional(),
  bookId: z.string().uuid("bookId must be a valid UUID.").optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).optional(),
  cursor: z.string().trim().max(200).optional(),
});

/* ------------------------------------------------------------------------- */
/* Cursor helpers                                                            */
/* ------------------------------------------------------------------------- */

interface NotebookCursor {
  createdAt: number;
  id: string;
}

function encodeCursor(createdAt: number, id: string): string {
  return `${createdAt}:${id}`;
}

function decodeCursor(raw: string): NotebookCursor {
  const match = /^(\d{1,16}):([0-9a-fA-F-]{36})$/.exec(raw);
  if (!match) {
    throw new ApiError(400, "INVALID_CURSOR", "The cursor is invalid or malformed.");
  }
  const createdAt = Number(match[1]);
  if (!Number.isSafeInteger(createdAt)) {
    throw new ApiError(400, "INVALID_CURSOR", "The cursor is invalid or malformed.");
  }
  return { createdAt, id: match[2] };
}

/* ------------------------------------------------------------------------- */
/* Mapping                                                                   */
/* ------------------------------------------------------------------------- */

function mapNotebookItem(row: NotebookRow): NotebookItemDto {
  return {
    type: row.type,
    id: row.id,
    bookId: row.book_id,
    bookTitle: row.book_title,
    authors: parseBookAuthors(row.book_authors),
    location: row.location,
    locationType: row.location_type,
    page: row.page,
    text: row.text,
    note: row.note,
    color: row.color,
    createdAt: iso(row.created_at) as string,
  };
}

/* ------------------------------------------------------------------------- */
/* Route                                                                     */
/* ------------------------------------------------------------------------- */

export const notebookRoutes = new Hono<AppEnv>();
notebookRoutes.use("*", resolveSession, requireAuth);

notebookRoutes.get("/", async (c) => {
  const user = c.get("user");
  const query = readQuery<z.infer<typeof notebookQuerySchema>>(
    c,
    notebookQuerySchema,
  );
  const limit = query.limit ?? DEFAULT_LIMIT;

  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (query.q) {
    const like = `%${escapeLike(query.q)}%`;
    clauses.push(
      `(IFNULL(x.text, '') LIKE ? ESCAPE '\\'
        OR IFNULL(x.note, '') LIKE ? ESCAPE '\\')`,
    );
    params.push(like, like);
  }
  if (query.type) {
    clauses.push("x.type = ?");
    params.push(query.type);
  }
  if (query.bookId) {
    clauses.push("x.book_id = ?");
    params.push(query.bookId);
  }
  if (query.cursor) {
    const cursor = decodeCursor(query.cursor);
    clauses.push("(x.created_at < ? OR (x.created_at = ? AND x.id < ?))");
    params.push(cursor.createdAt, cursor.createdAt, cursor.id);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const rows = await c.env.DB.prepare(
    `SELECT x.type,
            x.id,
            x.book_id,
            b.title  AS book_title,
            b.authors AS book_authors,
            x.location,
            x.location_type,
            x.page,
            x.text,
            x.note,
            x.color,
            x.created_at
       FROM (
         SELECT a.kind AS type,
                a.id,
                a.book_id,
                a.location,
                a.location_type,
                a.page,
                a.selected_text AS text,
                a.note,
                a.color,
                a.created_at
           FROM annotations a
          WHERE a.user_id = ?
         UNION ALL
         SELECT 'bookmark' AS type,
                bm.id,
                bm.book_id,
                bm.location,
                bm.location_type,
                bm.page,
                bm.label AS text,
                bm.note,
                bm.color,
                bm.created_at
           FROM bookmarks bm
          WHERE bm.user_id = ?
       ) x
       JOIN books b ON b.id = x.book_id
       ${where}
      ORDER BY x.created_at DESC, x.id DESC
      LIMIT ?`,
  )
    .bind(user.id, user.id, ...params, limit + 1)
    .all<NotebookRow>();

  const hasMore = rows.results.length > limit;
  const pageRows = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last ? encodeCursor(last.created_at, last.id) : null;

  return c.json(
    {
      data: pageRows.map(mapNotebookItem),
      meta: { nextCursor },
    },
    200,
  );
});
