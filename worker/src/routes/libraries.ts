/**
 * Library CRUD.
 *
 *   GET    /api/libraries       — flat list with direct + rolled-up book counts
 *   POST   /api/libraries       — create a top-level or sub-library (admin)
 *   PATCH  /api/libraries/:id   — rename/reparent/describe/reicon/reposition (admin)
 *   DELETE /api/libraries/:id   — reassign books + children, then delete (admin)
 *
 * Depth is enforced here: a library may be top-level or a direct child of a
 * top-level library, never deeper. The default library cannot be deleted.
 */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../types";
import {
  DEFAULT_LIBRARY_ID,
  requireLibrary,
  toLibraryDto,
  type LibraryCountRow,
} from "../lib/libraries";
import { ApiError, isUniqueViolation } from "../lib/errors";
import { created } from "../lib/response";
import { optionalText, readJson } from "../lib/validation";
import { requireAdmin, requireAuth, resolveSession } from "../middleware/auth";

const createLibrarySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    parentId: z.string().uuid("parentId must be a valid UUID.").nullable().optional(),
    description: optionalText(1000),
    icon: z.string().trim().max(100).nullable().optional(),
    position: z.number().int().min(0).optional(),
  })
  .strict();

const updateLibrarySchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    parentId: z.string().uuid("parentId must be a valid UUID.").nullable().optional(),
    description: optionalText(1000),
    icon: z.string().trim().max(100).nullable().optional(),
    position: z.number().int().min(0).optional(),
  })
  .strict();

export const libraryRoutes = new Hono<AppEnv>();

libraryRoutes.use("*", resolveSession, requireAuth);

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

function depthExceeded(message: string): never {
  throw new ApiError(422, "LIBRARY_DEPTH_EXCEEDED", message, { field: "parentId" });
}

function duplicateName(): never {
  throw new ApiError(
    409,
    "LIBRARY_EXISTS",
    "A library with that name already exists under the same parent.",
  );
}

/**
 * Reject a duplicate `(parent_id, name)` pair up front (the unique index is the
 * backstop). `excludeId` skips the row being updated.
 */
async function assertNameAvailable(
  env: AppEnv["Bindings"],
  parentId: string | null,
  name: string,
  excludeId: string | null = null,
): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT id FROM libraries
      WHERE IFNULL(parent_id, '') = IFNULL(?, '')
        AND name = ? COLLATE NOCASE
        AND (? IS NULL OR id <> ?)
      LIMIT 1`,
  )
    .bind(parentId, name, excludeId, excludeId)
    .first<{ id: string }>();
  if (row) duplicateName();
}

async function hasChildren(env: AppEnv["Bindings"], id: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS ok FROM libraries WHERE parent_id = ? LIMIT 1",
  )
    .bind(id)
    .first<{ ok: number }>();
  return Boolean(row);
}

/* ------------------------------------------------------------------------- */
/* Routes                                                                    */
/* ------------------------------------------------------------------------- */

libraryRoutes.get("/", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT l.*,
            (SELECT COUNT(*) FROM books b WHERE b.library_id = l.id) AS book_count
       FROM libraries l
      ORDER BY l.position, l.created_at`,
  ).all<LibraryCountRow>();

  // Roll direct child counts into their parent's total (depth is capped at 1).
  const totals = new Map<string, number>();
  for (const row of rows.results) totals.set(row.id, row.book_count);
  for (const row of rows.results) {
    if (row.parent_id) {
      totals.set(row.parent_id, (totals.get(row.parent_id) ?? 0) + row.book_count);
    }
  }

  const data = rows.results.map((row) =>
    toLibraryDto(row, row.book_count, totals.get(row.id) ?? row.book_count),
  );
  return c.json({ data }, 200);
});

libraryRoutes.post("/", requireAdmin, async (c) => {
  const user = c.get("user");
  const body = await readJson<z.infer<typeof createLibrarySchema>>(c, createLibrarySchema);

  const parentId = body.parentId ?? null;
  if (parentId !== null) {
    const parent = await requireLibrary(c.env, parentId);
    if (parent.parent_id !== null) {
      depthExceeded("Sub-libraries cannot contain their own sub-libraries.");
    }
  }

  await assertNameAvailable(c.env, parentId, body.name);

  const id = crypto.randomUUID();
  try {
    await c.env.DB.prepare(
      `INSERT INTO libraries
         (id, parent_id, name, description, icon, position, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        parentId,
        body.name,
        body.description ?? null,
        body.icon ?? null,
        body.position ?? 0,
        user.id,
      )
      .run();
  } catch (error) {
    if (isUniqueViolation(error, "libraries")) duplicateName();
    throw error;
  }

  const row = await requireLibrary(c.env, id);
  return created(c, toLibraryDto(row, 0));
});

libraryRoutes.patch("/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const row = await requireLibrary(c.env, id);
  const body = await readJson<z.infer<typeof updateLibrarySchema>>(c, updateLibrarySchema);

  const updates: string[] = [];
  const params: Array<string | number | null> = [];
  let name = row.name;
  let parentId = row.parent_id;
  let parentChanged = false;

  if (body.name !== undefined) {
    name = body.name;
    updates.push("name = ?");
    params.push(body.name);
  }

  if (body.parentId !== undefined) {
    const nextParentId = body.parentId;
    if (nextParentId === id) {
      throw new ApiError(422, "INVALID_LIBRARY_PARENT", "A library cannot be its own parent.");
    }
    if (nextParentId !== null) {
      const parent = await requireLibrary(c.env, nextParentId);
      if (parent.parent_id !== null) {
        depthExceeded("Sub-libraries cannot contain their own sub-libraries.");
      }
      if (await hasChildren(c.env, id)) {
        depthExceeded("Move or delete this library's sub-libraries before nesting it.");
      }
    }
    parentId = nextParentId;
    parentChanged = true;
    updates.push("parent_id = ?");
    params.push(nextParentId);
  }

  if (parentChanged || body.name !== undefined) {
    await assertNameAvailable(c.env, parentId, name, id);
  }

  if (body.description !== undefined) {
    updates.push("description = ?");
    params.push(body.description);
  }
  if (body.icon !== undefined) {
    updates.push("icon = ?");
    params.push(body.icon);
  }
  if (body.position !== undefined) {
    updates.push("position = ?");
    params.push(body.position);
  }

  if (updates.length > 0) {
    updates.push("updated_at = ?");
    params.push(Date.now());
    try {
      await c.env.DB.prepare(`UPDATE libraries SET ${updates.join(", ")} WHERE id = ?`)
        .bind(...params, id)
        .run();
    } catch (error) {
      if (isUniqueViolation(error, "libraries")) duplicateName();
      throw error;
    }
  }

  const updated = await requireLibrary(c.env, id);
  const countRow = await c.env.DB.prepare(
    `SELECT
        (SELECT COUNT(*) FROM books WHERE library_id = ?) AS book_count,
        (SELECT COUNT(*) FROM books
           WHERE library_id = ? OR library_id IN
             (SELECT id FROM libraries WHERE parent_id = ?)) AS total_book_count`,
  )
    .bind(id, id, id)
    .first<{ book_count: number; total_book_count: number }>();

  return c.json(
    {
      data: toLibraryDto(
        updated,
        countRow?.book_count ?? 0,
        countRow?.total_book_count ?? 0,
      ),
    },
    200,
  );
});

libraryRoutes.delete("/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  if (id === DEFAULT_LIBRARY_ID) {
    throw new ApiError(
      400,
      "DEFAULT_LIBRARY_PROTECTED",
      "The default library cannot be deleted.",
    );
  }

  const row = await requireLibrary(c.env, id);
  const target = row.parent_id ?? DEFAULT_LIBRARY_ID;

  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE books SET library_id = ? WHERE library_id = ?").bind(
      target,
      id,
    ),
    c.env.DB.prepare("UPDATE libraries SET parent_id = ? WHERE parent_id = ?").bind(
      target,
      id,
    ),
    c.env.DB.prepare("DELETE FROM libraries WHERE id = ?").bind(id),
  ]);

  return c.body(null, 204);
});
