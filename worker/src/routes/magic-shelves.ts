/**
 * Per-user magic shelves.
 *
 *   GET    /api/magic-shelves
 *   POST   /api/magic-shelves
 *   PATCH  /api/magic-shelves/:id
 *   DELETE /api/magic-shelves/:id
 *   POST   /api/magic-shelves/preview
 *   GET    /api/magic-shelves/:id/books
 *
 * Filters are stored as JSON and compiled to parameterized SQL on read; no raw
 * SQL is ever accepted from or returned to the client.
 */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, MagicShelfDto, MagicShelfFilter, MagicShelfRow } from "../types";
import { listBooks, loadTagsForBooks, mapBookSummary } from "../lib/books";
import { ApiError, isUniqueViolation } from "../lib/errors";
import {
  compileMagicFilter,
  countBooksForFilter,
  loadOwnedMagicShelf,
  parseMagicShelfFilter,
  parseStoredMagicFilter,
} from "../lib/magic-filters";
import { created, iso, noContent, paginated } from "../lib/response";
import {
  optionalText,
  readJson,
  readQuery,
  shelfBooksQuerySchema,
} from "../lib/validation";
import { requireAuth, resolveSession } from "../middleware/auth";

const createMagicShelfSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    icon: optionalText(64),
    filter: z.unknown(),
    position: z.number().int().min(0).optional(),
  })
  .strict();

const updateMagicShelfSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    icon: optionalText(64),
    filter: z.unknown().optional(),
    position: z.number().int().min(0).optional(),
  })
  .strict();

const previewSchema = z.object({ filter: z.unknown() }).strict();

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

function toMagicShelfDto(
  row: MagicShelfRow,
  filter: MagicShelfFilter,
  bookCount: number,
): MagicShelfDto {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon,
    filter,
    position: row.position,
    bookCount,
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
  };
}

/* ------------------------------------------------------------------------- */
/* Routes                                                                    */
/* ------------------------------------------------------------------------- */

export const magicShelfRoutes = new Hono<AppEnv>();
magicShelfRoutes.use("*", resolveSession, requireAuth);

magicShelfRoutes.get("/", async (c) => {
  const user = c.get("user");
  const rows = await c.env.DB.prepare(
    `SELECT * FROM magic_shelves
      WHERE user_id = ?
      ORDER BY position, created_at`,
  )
    .bind(user.id)
    .all<MagicShelfRow>();

  const data: MagicShelfDto[] = [];
  for (const row of rows.results) {
    const filter = parseStoredMagicFilter(row.filter_json);
    const bookCount = await countBooksForFilter(c.env, user.id, filter);
    data.push(toMagicShelfDto(row, filter, bookCount));
  }

  return c.json({ data }, 200);
});

magicShelfRoutes.post("/", async (c) => {
  const user = c.get("user");
  const body = await readJson<z.infer<typeof createMagicShelfSchema>>(
    c,
    createMagicShelfSchema,
  );
  const filter = parseMagicShelfFilter(body.filter);
  const now = Date.now();
  const id = crypto.randomUUID();

  try {
    await c.env.DB.prepare(
      `INSERT INTO magic_shelves
         (id, user_id, name, icon, filter_json, position, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        user.id,
        body.name,
        body.icon ?? null,
        JSON.stringify(filter),
        body.position ?? 0,
        now,
        now,
      )
      .run();
  } catch (error) {
    if (isUniqueViolation(error, "magic_shelves.user_id")) {
      throw new ApiError(
        409,
        "MAGIC_SHELF_EXISTS",
        "A magic shelf with that name already exists.",
      );
    }
    throw error;
  }

  const row = await loadOwnedMagicShelf(c.env, user.id, id);
  const bookCount = await countBooksForFilter(c.env, user.id, filter);
  return created(c, toMagicShelfDto(row, filter, bookCount));
});

magicShelfRoutes.post("/preview", async (c) => {
  const user = c.get("user");
  const body = await readJson<z.infer<typeof previewSchema>>(c, previewSchema);
  const filter = parseMagicShelfFilter(body.filter);
  const count = await countBooksForFilter(c.env, user.id, filter);
  return c.json({ data: { count } }, 200);
});

magicShelfRoutes.patch("/:id", async (c) => {
  const user = c.get("user");
  const row = await loadOwnedMagicShelf(c.env, user.id, c.req.param("id"));
  const body = await readJson<z.infer<typeof updateMagicShelfSchema>>(
    c,
    updateMagicShelfSchema,
  );

  const updates: string[] = [];
  const params: Array<string | number | null> = [];
  let filter = parseStoredMagicFilter(row.filter_json);

  if (body.name !== undefined) {
    updates.push("name = ?");
    params.push(body.name);
  }
  if (body.icon !== undefined) {
    updates.push("icon = ?");
    params.push(body.icon);
  }
  if (body.filter !== undefined) {
    filter = parseMagicShelfFilter(body.filter);
    updates.push("filter_json = ?");
    params.push(JSON.stringify(filter));
  }
  if (body.position !== undefined) {
    updates.push("position = ?");
    params.push(body.position);
  }

  if (updates.length > 0) {
    updates.push("updated_at = ?");
    params.push(Date.now());
    try {
      await c.env.DB.prepare(
        `UPDATE magic_shelves SET ${updates.join(", ")} WHERE id = ?`,
      )
        .bind(...params, row.id)
        .run();
    } catch (error) {
      if (isUniqueViolation(error, "magic_shelves.user_id")) {
        throw new ApiError(
          409,
          "MAGIC_SHELF_EXISTS",
          "A magic shelf with that name already exists.",
        );
      }
      throw error;
    }
  }

  const updated = await loadOwnedMagicShelf(c.env, user.id, row.id);
  const bookCount = await countBooksForFilter(c.env, user.id, filter);
  return c.json({ data: toMagicShelfDto(updated, filter, bookCount) }, 200);
});

magicShelfRoutes.delete("/:id", async (c) => {
  const user = c.get("user");
  const row = await loadOwnedMagicShelf(c.env, user.id, c.req.param("id"));
  await c.env.DB.prepare("DELETE FROM magic_shelves WHERE id = ?")
    .bind(row.id)
    .run();
  return noContent(c);
});

magicShelfRoutes.get("/:id/books", async (c) => {
  const user = c.get("user");
  const row = await loadOwnedMagicShelf(c.env, user.id, c.req.param("id"));
  const filter = parseStoredMagicFilter(row.filter_json);
  const compiled = compileMagicFilter(filter, user.id);

  const query = readQuery<z.infer<typeof shelfBooksQuerySchema>>(
    c,
    shelfBooksQuerySchema,
  );
  const page = query.page ?? 1;
  const perPage = query.per_page ?? 24;

  const { rows, total } = await listBooks(c.env, user.id, {
    q: query.q,
    sort: query.sort,
    order: query.order,
    page,
    perPage,
    includeProgress: true,
    extraFilters: [compiled],
  });

  const tags = await loadTagsForBooks(
    c.env,
    rows.map((bookRow) => bookRow.id),
  );
  const data = rows.map((bookRow) =>
    mapBookSummary(bookRow, tags.get(bookRow.id) ?? [], true),
  );

  return paginated(c, data, page, perPage, total);
});
