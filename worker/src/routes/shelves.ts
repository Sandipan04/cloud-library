/** Per-user shelf CRUD and shelf/book membership. */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ShelfDto, ShelfRow } from "../types";
import {
  listBooks,
  loadTagsForBooks,
  mapBookSummary,
} from "../lib/books";
import { ApiError, isUniqueViolation } from "../lib/errors";
import { created, iso, paginated } from "../lib/response";
import {
  optionalText,
  readJson,
  readQuery,
  shelfBooksQuerySchema,
} from "../lib/validation";
import { requireAuth, resolveSession } from "../middleware/auth";

interface ShelfRowWithCount extends ShelfRow {
  book_count: number;
}

const createShelfSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: optionalText(1000),
    position: z.number().int().min(0).optional(),
  })
  .strict();

const updateShelfSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    description: optionalText(1000),
    position: z.number().int().min(0).optional(),
  })
  .strict();

const bookIdsSchema = z
  .object({
    bookIds: z.array(z.string().uuid()).min(1).max(100),
  })
  .strict();

export const shelfRoutes = new Hono<AppEnv>();

shelfRoutes.use("*", resolveSession, requireAuth);

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

async function loadShelfRow(
  env: AppEnv["Bindings"],
  userId: string,
  shelfId: string,
): Promise<ShelfRowWithCount> {
  const row = await env.DB.prepare(
    `SELECT s.*,
            (SELECT COUNT(*) FROM book_shelves bs WHERE bs.shelf_id = s.id) AS book_count
       FROM shelves s
      WHERE s.id = ? AND s.user_id = ?`,
  )
    .bind(shelfId, userId)
    .first<ShelfRowWithCount>();
  if (!row) throw new ApiError(404, "SHELF_NOT_FOUND", "Shelf not found.");
  return row;
}

async function coversForShelves(
  env: AppEnv["Bindings"],
  shelfIds: readonly string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (shelfIds.length === 0) return result;

  const placeholders = shelfIds.map(() => "?").join(",");
  const rows = await env.DB.prepare(
    `SELECT bs.shelf_id, b.id AS book_id, b.updated_at AS book_updated_at
       FROM book_shelves bs
       JOIN books b ON b.id = bs.book_id
      WHERE bs.shelf_id IN (${placeholders}) AND b.cover_r2_key IS NOT NULL
      ORDER BY bs.shelf_id, bs.position, bs.added_at`,
  )
    .bind(...shelfIds)
    .all<{ shelf_id: string; book_id: string; book_updated_at: number }>();

  for (const row of rows.results) {
    const list = result.get(row.shelf_id) ?? [];
    if (list.length < 4) {
      list.push(`/api/books/${row.book_id}/cover?v=${row.book_updated_at}`);
      result.set(row.shelf_id, list);
    }
  }
  return result;
}

function toShelfDto(row: ShelfRowWithCount, coverUrls: string[]): ShelfDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    position: row.position,
    bookCount: row.book_count,
    coverUrls,
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
  };
}

/* ------------------------------------------------------------------------- */
/* Routes                                                                    */
/* ------------------------------------------------------------------------- */

shelfRoutes.get("/", async (c) => {
  const user = c.get("user");
  const rows = await c.env.DB.prepare(
    `SELECT s.*,
            (SELECT COUNT(*) FROM book_shelves bs WHERE bs.shelf_id = s.id) AS book_count
       FROM shelves s
      WHERE s.user_id = ?
      ORDER BY s.position, s.created_at`,
  )
    .bind(user.id)
    .all<ShelfRowWithCount>();

  const covers = await coversForShelves(
    c.env,
    rows.results.map((row) => row.id),
  );
  return c.json(
    { data: rows.results.map((row) => toShelfDto(row, covers.get(row.id) ?? [])) },
    200,
  );
});

shelfRoutes.post("/", async (c) => {
  const user = c.get("user");
  const body = await readJson<z.infer<typeof createShelfSchema>>(c, createShelfSchema);
  const now = Date.now();
  const shelfId = crypto.randomUUID();

  try {
    await c.env.DB.prepare(
      `INSERT INTO shelves (id, user_id, name, description, position, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        shelfId,
        user.id,
        body.name,
        body.description ?? null,
        body.position ?? 0,
        now,
        now,
      )
      .run();
  } catch (error) {
    if (isUniqueViolation(error, "shelves.user_id")) {
      throw new ApiError(409, "SHELF_EXISTS", "A shelf with that name already exists.");
    }
    throw error;
  }

  const row = await loadShelfRow(c.env, user.id, shelfId);
  return created(c, toShelfDto(row, []));
});

shelfRoutes.get("/:id", async (c) => {
  const user = c.get("user");
  const row = await loadShelfRow(c.env, user.id, c.req.param("id"));
  const covers = await coversForShelves(c.env, [row.id]);
  return c.json({ data: toShelfDto(row, covers.get(row.id) ?? []) }, 200);
});

shelfRoutes.patch("/:id", async (c) => {
  const user = c.get("user");
  const row = await loadShelfRow(c.env, user.id, c.req.param("id"));
  const body = await readJson<z.infer<typeof updateShelfSchema>>(c, updateShelfSchema);

  const updates: string[] = [];
  const params: Array<string | number | null> = [];
  if (body.name !== undefined) {
    updates.push("name = ?");
    params.push(body.name);
  }
  if (body.description !== undefined) {
    updates.push("description = ?");
    params.push(body.description);
  }
  if (body.position !== undefined) {
    updates.push("position = ?");
    params.push(body.position);
  }

  if (updates.length > 0) {
    updates.push("updated_at = ?");
    params.push(Date.now());
    try {
      await c.env.DB.prepare(`UPDATE shelves SET ${updates.join(", ")} WHERE id = ?`)
        .bind(...params, row.id)
        .run();
    } catch (error) {
      if (isUniqueViolation(error, "shelves.user_id")) {
        throw new ApiError(409, "SHELF_EXISTS", "A shelf with that name already exists.");
      }
      throw error;
    }
  }

  const updated = await loadShelfRow(c.env, user.id, row.id);
  const covers = await coversForShelves(c.env, [updated.id]);
  return c.json({ data: toShelfDto(updated, covers.get(updated.id) ?? []) }, 200);
});

shelfRoutes.delete("/:id", async (c) => {
  const user = c.get("user");
  const row = await loadShelfRow(c.env, user.id, c.req.param("id"));
  await c.env.DB.prepare("DELETE FROM shelves WHERE id = ?").bind(row.id).run();
  return c.body(null, 204);
});

shelfRoutes.get("/:id/books", async (c) => {
  const user = c.get("user");
  const row = await loadShelfRow(c.env, user.id, c.req.param("id"));
  const query = readQuery<z.infer<typeof shelfBooksQuerySchema>>(c, shelfBooksQuerySchema);
  const page = query.page ?? 1;
  const perPage = query.per_page ?? 24;

  const { rows, total } = await listBooks(c.env, user.id, {
    q: query.q,
    shelfId: row.id,
    sort: query.sort,
    order: query.order,
    page,
    perPage,
    includeProgress: true,
  });

  const tags = await loadTagsForBooks(c.env, rows.map((bookRow) => bookRow.id));
  const data = rows.map((bookRow) =>
    mapBookSummary(bookRow, tags.get(bookRow.id) ?? [], true),
  );

  return paginated(c, data, page, perPage, total);
});

shelfRoutes.post("/:id/books", async (c) => {
  const user = c.get("user");
  const row = await loadShelfRow(c.env, user.id, c.req.param("id"));
  const body = await readJson<z.infer<typeof bookIdsSchema>>(c, bookIdsSchema);
  const ids = [...new Set(body.bookIds)];

  const placeholders = ids.map(() => "?").join(",");
  const [books, membership] = await Promise.all([
    c.env.DB.prepare(`SELECT id FROM books WHERE id IN (${placeholders})`)
      .bind(...ids)
      .all<{ id: string }>(),
    c.env.DB.prepare(
      `SELECT book_id FROM book_shelves WHERE shelf_id = ? AND book_id IN (${placeholders})`,
    )
      .bind(row.id, ...ids)
      .all<{ book_id: string }>(),
  ]);

  const found = new Set(books.results.map((b) => b.id));
  const missingIds = ids.filter((id) => !found.has(id));
  if (missingIds.length > 0) {
    throw new ApiError(404, "BOOKS_NOT_FOUND", "One or more books were not found.", {
      missingIds,
    });
  }

  const existing = new Set(membership.results.map((b) => b.book_id));
  const toAdd = ids.filter((id) => !existing.has(id));
  const alreadyPresent = ids.length - toAdd.length;

  if (toAdd.length > 0) {
    const maxRow = await c.env.DB.prepare(
      "SELECT COALESCE(MAX(position), -1) AS max_position FROM book_shelves WHERE shelf_id = ?",
    )
      .bind(row.id)
      .first<{ max_position: number }>();
    const start = (maxRow?.max_position ?? -1) + 1;
    await c.env.DB.batch(
      toAdd.map((bookId, index) =>
        c.env.DB.prepare(
          "INSERT OR IGNORE INTO book_shelves (book_id, shelf_id, position) VALUES (?, ?, ?)",
        ).bind(bookId, row.id, start + index),
      ),
    );
  }

  return c.json({ data: { added: toAdd.length, alreadyPresent } }, 200);
});

shelfRoutes.patch("/:id/books", async (c) => {
  const user = c.get("user");
  const row = await loadShelfRow(c.env, user.id, c.req.param("id"));
  const body = await readJson<z.infer<typeof bookIdsSchema>>(c, bookIdsSchema);
  const ids = [...new Set(body.bookIds)];

  const placeholders = ids.map(() => "?").join(",");
  const membership = await c.env.DB.prepare(
    `SELECT book_id FROM book_shelves WHERE shelf_id = ? AND book_id IN (${placeholders})`,
  )
    .bind(row.id, ...ids)
    .all<{ book_id: string }>();
  const existing = new Set(membership.results.map((b) => b.book_id));

  const updates = ids
    .map((bookId, index) => ({ bookId, index }))
    .filter((entry) => existing.has(entry.bookId));

  if (updates.length > 0) {
    await c.env.DB.batch(
      updates.map((entry) =>
        c.env.DB.prepare(
          "UPDATE book_shelves SET position = ? WHERE shelf_id = ? AND book_id = ?",
        ).bind(entry.index, row.id, entry.bookId),
      ),
    );
  }

  return c.json({ data: { updated: updates.length } }, 200);
});

shelfRoutes.delete("/:id/books/:bookId", async (c) => {
  const user = c.get("user");
  const row = await loadShelfRow(c.env, user.id, c.req.param("id"));
  await c.env.DB.prepare(
    "DELETE FROM book_shelves WHERE shelf_id = ? AND book_id = ?",
  )
    .bind(row.id, c.req.param("bookId"))
    .run();
  return c.body(null, 204);
});
