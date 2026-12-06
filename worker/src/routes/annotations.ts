/**
 * Bookmarks and annotations.
 *
 *   GET/POST   /api/books/:id/bookmarks     PATCH/DELETE /api/bookmarks/:id
 *   GET/POST   /api/books/:id/annotations   PATCH/DELETE /api/annotations/:id
 *
 * Annotations map the API `type` field to the DB `kind` column, and persist
 * PDF highlight rectangles as JSON text.
 */

import { Hono } from "hono";
import { z } from "zod";
import type {
  AnnotationDto,
  AnnotationRectDto,
  AnnotationRow,
  AppEnv,
  BookmarkDto,
  BookmarkRow,
} from "../types";
import { requireBookRow } from "../lib/books";
import { ApiError, isUniqueViolation } from "../lib/errors";
import { created, iso, noContent } from "../lib/response";
import { optionalText, readJson } from "../lib/validation";
import { requireAuth, resolveSession } from "../middleware/auth";

/* ------------------------------------------------------------------------- */
/* Schemas                                                                   */
/* ------------------------------------------------------------------------- */

const createBookmarkSchema = z
  .object({
    location: z.string().trim().min(1).max(2_000),
    locationType: z.enum(["page", "cfi"]),
    page: z.number().int().min(0).nullable().optional(),
    label: optionalText(500),
    note: optionalText(5_000),
    color: optionalText(32),
  })
  .strict();

const updateBookmarkSchema = z
  .object({
    label: optionalText(500),
    note: optionalText(5_000),
    color: optionalText(32),
  })
  .strict();

const rectSchema = z
  .object({
    x: z.number(),
    y: z.number(),
    w: z.number(),
    h: z.number(),
  })
  .strict();

const createAnnotationSchema = z
  .object({
    type: z.enum(["highlight", "note"]),
    location: z.string().trim().min(1).max(2_000),
    endLocation: optionalText(2_000),
    locationType: z.enum(["page", "cfi"]),
    page: z.number().int().min(0).nullable().optional(),
    selectedText: optionalText(20_000),
    note: optionalText(20_000),
    color: optionalText(32),
    rects: z.array(rectSchema).max(500).nullable().optional(),
  })
  .strict();

const updateAnnotationSchema = z
  .object({
    note: optionalText(20_000),
    color: optionalText(32),
    selectedText: optionalText(20_000),
  })
  .strict();

/* ------------------------------------------------------------------------- */
/* Mapping / loading                                                         */
/* ------------------------------------------------------------------------- */

function mapBookmark(row: BookmarkRow): BookmarkDto {
  return {
    id: row.id,
    bookId: row.book_id,
    location: row.location,
    locationType: row.location_type,
    page: row.page,
    label: row.label,
    note: row.note,
    color: row.color,
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
  };
}

function parseRects(raw: string | null): AnnotationRectDto[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .filter(
        (entry): entry is AnnotationRectDto =>
          entry &&
          typeof entry.x === "number" &&
          typeof entry.y === "number" &&
          typeof entry.w === "number" &&
          typeof entry.h === "number",
      )
      .map(({ x, y, w, h }) => ({ x, y, w, h }));
  } catch {
    return null;
  }
}

function mapAnnotation(row: AnnotationRow): AnnotationDto {
  return {
    id: row.id,
    bookId: row.book_id,
    type: row.kind,
    location: row.location,
    endLocation: row.end_location,
    locationType: row.location_type,
    page: row.page,
    selectedText: row.selected_text,
    note: row.note,
    color: row.color,
    rects: parseRects(row.rects),
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
  };
}

async function loadBookmark(
  env: AppEnv["Bindings"],
  userId: string,
  id: string,
): Promise<BookmarkRow> {
  const row = await env.DB.prepare(
    "SELECT * FROM bookmarks WHERE id = ? AND user_id = ?",
  )
    .bind(id, userId)
    .first<BookmarkRow>();
  if (!row) throw new ApiError(404, "BOOKMARK_NOT_FOUND", "Bookmark not found.");
  return row;
}

async function loadAnnotation(
  env: AppEnv["Bindings"],
  userId: string,
  id: string,
): Promise<AnnotationRow> {
  const row = await env.DB.prepare(
    "SELECT * FROM annotations WHERE id = ? AND user_id = ?",
  )
    .bind(id, userId)
    .first<AnnotationRow>();
  if (!row) {
    throw new ApiError(404, "ANNOTATION_NOT_FOUND", "Annotation not found.");
  }
  return row;
}

/* ------------------------------------------------------------------------- */
/* Bookmarks                                                                 */
/* ------------------------------------------------------------------------- */

export const bookBookmarkRoutes = new Hono<AppEnv>();
bookBookmarkRoutes.use("*", resolveSession, requireAuth);

bookBookmarkRoutes.get("/:id/bookmarks", async (c) => {
  const user = c.get("user");
  const bookId = c.req.param("id");
  await requireBookRow(c.env, bookId);

  const rows = await c.env.DB.prepare(
    `SELECT * FROM bookmarks
      WHERE user_id = ? AND book_id = ?
      ORDER BY created_at ASC`,
  )
    .bind(user.id, bookId)
    .all<BookmarkRow>();

  return c.json({ data: rows.results.map(mapBookmark) }, 200);
});

bookBookmarkRoutes.post("/:id/bookmarks", async (c) => {
  const user = c.get("user");
  const bookId = c.req.param("id");
  await requireBookRow(c.env, bookId);

  const body = await readJson<z.infer<typeof createBookmarkSchema>>(
    c,
    createBookmarkSchema,
  );
  const now = Date.now();
  const id = crypto.randomUUID();

  try {
    await c.env.DB.prepare(
      `INSERT INTO bookmarks
         (id, user_id, book_id, location, location_type, page, label, note, color,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        user.id,
        bookId,
        body.location,
        body.locationType,
        body.page ?? null,
        body.label ?? null,
        body.note ?? null,
        body.color ?? null,
        now,
        now,
      )
      .run();
  } catch (error) {
    if (isUniqueViolation(error, "bookmarks")) {
      throw new ApiError(
        409,
        "BOOKMARK_EXISTS",
        "A bookmark already exists at this location.",
      );
    }
    throw error;
  }

  const row = await loadBookmark(c.env, user.id, id);
  return created(c, mapBookmark(row));
});

export const bookmarkItemRoutes = new Hono<AppEnv>();
bookmarkItemRoutes.use("*", resolveSession, requireAuth);

bookmarkItemRoutes.patch("/:id", async (c) => {
  const user = c.get("user");
  const row = await loadBookmark(c.env, user.id, c.req.param("id"));
  const body = await readJson<z.infer<typeof updateBookmarkSchema>>(
    c,
    updateBookmarkSchema,
  );

  const updates: string[] = [];
  const params: Array<string | number | null> = [];
  if (body.label !== undefined) {
    updates.push("label = ?");
    params.push(body.label);
  }
  if (body.note !== undefined) {
    updates.push("note = ?");
    params.push(body.note);
  }
  if (body.color !== undefined) {
    updates.push("color = ?");
    params.push(body.color);
  }

  if (updates.length > 0) {
    updates.push("updated_at = ?");
    params.push(Date.now());
    await c.env.DB.prepare(
      `UPDATE bookmarks SET ${updates.join(", ")} WHERE id = ?`,
    )
      .bind(...params, row.id)
      .run();
  }

  const updated = await loadBookmark(c.env, user.id, row.id);
  return c.json({ data: mapBookmark(updated) }, 200);
});

bookmarkItemRoutes.delete("/:id", async (c) => {
  const user = c.get("user");
  const row = await loadBookmark(c.env, user.id, c.req.param("id"));
  await c.env.DB.prepare("DELETE FROM bookmarks WHERE id = ?")
    .bind(row.id)
    .run();
  return noContent(c);
});

/* ------------------------------------------------------------------------- */
/* Annotations                                                               */
/* ------------------------------------------------------------------------- */

export const bookAnnotationRoutes = new Hono<AppEnv>();
bookAnnotationRoutes.use("*", resolveSession, requireAuth);

bookAnnotationRoutes.get("/:id/annotations", async (c) => {
  const user = c.get("user");
  const bookId = c.req.param("id");
  await requireBookRow(c.env, bookId);

  const rows = await c.env.DB.prepare(
    `SELECT * FROM annotations
      WHERE user_id = ? AND book_id = ?
      ORDER BY created_at ASC`,
  )
    .bind(user.id, bookId)
    .all<AnnotationRow>();

  return c.json({ data: rows.results.map(mapAnnotation) }, 200);
});

bookAnnotationRoutes.post("/:id/annotations", async (c) => {
  const user = c.get("user");
  const bookId = c.req.param("id");
  await requireBookRow(c.env, bookId);

  const body = await readJson<z.infer<typeof createAnnotationSchema>>(
    c,
    createAnnotationSchema,
  );
  const now = Date.now();
  const id = crypto.randomUUID();
  const rects = body.rects && body.rects.length > 0 ? JSON.stringify(body.rects) : null;

  await c.env.DB.prepare(
    `INSERT INTO annotations
       (id, user_id, book_id, kind, location, end_location, location_type, page,
        selected_text, note, color, rects, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      user.id,
      bookId,
      body.type,
      body.location,
      body.endLocation ?? null,
      body.locationType,
      body.page ?? null,
      body.selectedText ?? null,
      body.note ?? null,
      body.color ?? null,
      rects,
      now,
      now,
    )
    .run();

  const row = await loadAnnotation(c.env, user.id, id);
  return created(c, mapAnnotation(row));
});

export const annotationItemRoutes = new Hono<AppEnv>();
annotationItemRoutes.use("*", resolveSession, requireAuth);

annotationItemRoutes.patch("/:id", async (c) => {
  const user = c.get("user");
  const row = await loadAnnotation(c.env, user.id, c.req.param("id"));
  const body = await readJson<z.infer<typeof updateAnnotationSchema>>(
    c,
    updateAnnotationSchema,
  );

  const updates: string[] = [];
  const params: Array<string | number | null> = [];
  if (body.note !== undefined) {
    updates.push("note = ?");
    params.push(body.note);
  }
  if (body.color !== undefined) {
    updates.push("color = ?");
    params.push(body.color);
  }
  if (body.selectedText !== undefined) {
    updates.push("selected_text = ?");
    params.push(body.selectedText);
  }

  if (updates.length > 0) {
    updates.push("updated_at = ?");
    params.push(Date.now());
    await c.env.DB.prepare(
      `UPDATE annotations SET ${updates.join(", ")} WHERE id = ?`,
    )
      .bind(...params, row.id)
      .run();
  }

  const updated = await loadAnnotation(c.env, user.id, row.id);
  return c.json({ data: mapAnnotation(updated) }, 200);
});

annotationItemRoutes.delete("/:id", async (c) => {
  const user = c.get("user");
  const row = await loadAnnotation(c.env, user.id, c.req.param("id"));
  await c.env.DB.prepare("DELETE FROM annotations WHERE id = ?")
    .bind(row.id)
    .run();
  return noContent(c);
});
