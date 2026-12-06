/**
 * Admin metadata manager.
 *
 *   GET  /api/admin/metadata/facets?type=author|tag|series|publisher
 *   POST /api/admin/metadata/rename   { type, from, to }
 *   POST /api/admin/metadata/merge    { type, sources[], target }
 *   POST /api/admin/metadata/delete   { type, name, mode, target? }
 *
 * Metadata is spread across three storage shapes: authors live in the JSON
 * `books.authors` array, tags are relational (`tags` + `book_tags`), and series
 * / publisher are scalar columns. Each handler resolves the right shape and
 * keeps every bulk write chunked inside D1 limits.
 */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../types";
import { parseBookAuthors, resolveTagIds } from "../lib/books";
import { chunk, ID_CHUNK, placeholders, runBatched } from "../lib/d1-batch";
import { ApiError, isUniqueViolation } from "../lib/errors";
import { ok } from "../lib/response";
import { readJson, readQuery } from "../lib/validation";
import { requireAdmin, requireAuth, resolveSession } from "../middleware/auth";

const facetTypeSchema = z.enum(["author", "tag", "series", "publisher"]);
type FacetType = z.infer<typeof facetTypeSchema>;
type ScalarColumn = "series" | "publisher";

const facetsQuerySchema = z.object({ type: facetTypeSchema });

const renameSchema = z
  .object({
    type: facetTypeSchema,
    from: z.string().trim().min(1).max(300),
    to: z.string().trim().min(1).max(300),
  })
  .strict();

const mergeSchema = z
  .object({
    type: facetTypeSchema,
    sources: z.array(z.string().trim().min(1).max(300)).min(1).max(50),
    target: z.string().trim().min(1).max(300),
  })
  .strict();

const deleteSchema = z
  .object({
    type: facetTypeSchema,
    name: z.string().trim().min(1).max(300),
    mode: z.enum(["reassign", "strip"]),
    target: z.string().trim().min(1).max(300).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.mode === "reassign" && !value.target) {
      ctx.addIssue({
        code: "custom",
        path: ["target"],
        message: "target is required when mode is reassign.",
      });
    }
  });

interface FacetRow {
  name: string;
  count: number;
}

/** The only columns we ever interpolate; never derived from user input. */
function scalarColumn(type: FacetType): ScalarColumn {
  return type === "series" ? "series" : "publisher";
}

/* ------------------------------------------------------------------------- */
/* Facets                                                                    */
/* ------------------------------------------------------------------------- */

async function loadFacets(
  env: AppEnv["Bindings"],
  type: FacetType,
): Promise<FacetRow[]> {
  let sql: string;
  switch (type) {
    case "author":
      sql = `SELECT je.value AS name, COUNT(DISTINCT b.id) AS count
               FROM books b, json_each(b.authors) je
              WHERE je.value IS NOT NULL AND length(trim(je.value)) > 0
              GROUP BY je.value
              ORDER BY COUNT(DISTINCT b.id) DESC, je.value COLLATE NOCASE ASC`;
      break;
    case "tag":
      sql = `SELECT t.name AS name, COUNT(DISTINCT bt.book_id) AS count
               FROM tags t
               LEFT JOIN book_tags bt ON bt.tag_id = t.id
              GROUP BY t.id
              ORDER BY COUNT(DISTINCT bt.book_id) DESC, t.name COLLATE NOCASE ASC`;
      break;
    case "series":
    case "publisher": {
      const column = scalarColumn(type);
      sql = `SELECT b.${column} AS name, COUNT(*) AS count
               FROM books b
              WHERE b.${column} IS NOT NULL AND length(trim(b.${column})) > 0
              GROUP BY b.${column}
              ORDER BY COUNT(*) DESC, b.${column} COLLATE NOCASE ASC`;
      break;
    }
  }

  const rows = await env.DB.prepare(sql).all<FacetRow>();
  return rows.results;
}

/* ------------------------------------------------------------------------- */
/* Author operations (JSON array)                                            */
/* ------------------------------------------------------------------------- */

/** Ids of every book whose `authors` array contains `name`. */
async function bookIdsWithAuthor(
  env: AppEnv["Bindings"],
  name: string,
): Promise<string[]> {
  const rows = await env.DB.prepare(
    `SELECT id FROM books
      WHERE EXISTS (
        SELECT 1 FROM json_each(books.authors) je WHERE je.value = ?
      )`,
  )
    .bind(name)
    .all<{ id: string }>();
  return rows.results.map((row) => row.id);
}

async function renameAuthor(
  env: AppEnv["Bindings"],
  from: string,
  to: string,
): Promise<number> {
  const ids = await bookIdsWithAuthor(env, from);
  if (ids.length === 0) return 0;

  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  for (const part of chunk(ids, ID_CHUNK)) {
    statements.push(
      env.DB.prepare(
        `UPDATE books
            SET authors = (
                  SELECT json_group_array(CASE WHEN value = ? THEN ? ELSE value END)
                    FROM json_each(books.authors)
                ),
                updated_at = ?
          WHERE id IN (${placeholders(part.length)})`,
      ).bind(from, to, now, ...part),
    );
  }
  return runBatched(env, statements);
}

async function mergeAuthors(
  env: AppEnv["Bindings"],
  sources: readonly string[],
  target: string,
): Promise<number> {
  const sourceSet = new Set(sources);
  if (sourceSet.size === 0) return 0;

  const rows = await env.DB.prepare(
    `SELECT id, authors FROM books
      WHERE EXISTS (
        SELECT 1 FROM json_each(books.authors) je
         WHERE je.value IN (${placeholders(sources.length)})
      )`,
  )
    .bind(...sources)
    .all<{ id: string; authors: string }>();

  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  for (const row of rows.results) {
    const seen = new Set<string>();
    const next: string[] = [];
    let changed = false;

    for (const author of parseBookAuthors(row.authors)) {
      const mapped = sourceSet.has(author) ? target : author;
      const key = mapped.toLowerCase();
      if (seen.has(key)) {
        changed = true;
        continue;
      }
      seen.add(key);
      if (mapped !== author) changed = true;
      next.push(mapped);
    }

    if (!changed) continue;
    statements.push(
      env.DB.prepare("UPDATE books SET authors = ?, updated_at = ? WHERE id = ?").bind(
        JSON.stringify(next),
        now,
        row.id,
      ),
    );
  }

  return runBatched(env, statements);
}

async function stripAuthor(
  env: AppEnv["Bindings"],
  name: string,
): Promise<number> {
  const ids = await bookIdsWithAuthor(env, name);
  if (ids.length === 0) return 0;

  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  for (const part of chunk(ids, ID_CHUNK)) {
    statements.push(
      env.DB.prepare(
        `UPDATE books
            SET authors = COALESCE(
                  (SELECT json_group_array(value)
                     FROM json_each(books.authors)
                    WHERE value <> ?),
                  '[]'),
                updated_at = ?
          WHERE id IN (${placeholders(part.length)})`,
      ).bind(name, now, ...part),
    );
  }
  return runBatched(env, statements);
}

/* ------------------------------------------------------------------------- */
/* Scalar operations (series / publisher)                                    */
/* ------------------------------------------------------------------------- */

async function renameScalar(
  env: AppEnv["Bindings"],
  column: ScalarColumn,
  from: string,
  to: string,
): Promise<number> {
  const rows = await env.DB.prepare(`SELECT id FROM books WHERE ${column} = ?`)
    .bind(from)
    .all<{ id: string }>();
  const ids = rows.results.map((row) => row.id);
  if (ids.length === 0) return 0;

  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  for (const part of chunk(ids, ID_CHUNK)) {
    statements.push(
      env.DB.prepare(
        `UPDATE books SET ${column} = ?, updated_at = ?
          WHERE id IN (${placeholders(part.length)})`,
      ).bind(to, now, ...part),
    );
  }
  return runBatched(env, statements);
}

async function mergeScalar(
  env: AppEnv["Bindings"],
  column: ScalarColumn,
  sources: readonly string[],
  target: string,
): Promise<number> {
  if (sources.length === 0) return 0;

  const rows = await env.DB.prepare(
    `SELECT id FROM books WHERE ${column} IN (${placeholders(sources.length)})`,
  )
    .bind(...sources)
    .all<{ id: string }>();
  const ids = rows.results.map((row) => row.id);
  if (ids.length === 0) return 0;

  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  for (const part of chunk(ids, ID_CHUNK)) {
    statements.push(
      env.DB.prepare(
        `UPDATE books SET ${column} = ?, updated_at = ?
          WHERE id IN (${placeholders(part.length)})`,
      ).bind(target, now, ...part),
    );
  }
  return runBatched(env, statements);
}

async function stripScalar(
  env: AppEnv["Bindings"],
  column: ScalarColumn,
  name: string,
): Promise<number> {
  const result = await env.DB.prepare(
    `UPDATE books SET ${column} = NULL, updated_at = ? WHERE ${column} = ?`,
  )
    .bind(Date.now(), name)
    .run();
  return result.meta.changes ?? 0;
}

/* ------------------------------------------------------------------------- */
/* Tag operations (relational)                                               */
/* ------------------------------------------------------------------------- */

async function countTagBooks(
  env: AppEnv["Bindings"],
  tagId: string,
): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM book_tags WHERE tag_id = ?",
  )
    .bind(tagId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function renameTag(
  env: AppEnv["Bindings"],
  from: string,
  to: string,
): Promise<number> {
  const source = await env.DB.prepare(
    "SELECT id, name FROM tags WHERE name = ? COLLATE NOCASE",
  )
    .bind(from)
    .first<{ id: string; name: string }>();
  if (!source) return 0;

  const target = await env.DB.prepare(
    "SELECT id FROM tags WHERE name = ? COLLATE NOCASE",
  )
    .bind(to)
    .first<{ id: string }>();
  if (target && target.id !== source.id) {
    throw new ApiError(409, "TAG_EXISTS", "A tag with that name already exists.");
  }

  try {
    await env.DB.prepare("UPDATE tags SET name = ? WHERE id = ?")
      .bind(to, source.id)
      .run();
  } catch (error) {
    if (isUniqueViolation(error, "tags")) {
      throw new ApiError(409, "TAG_EXISTS", "A tag with that name already exists.");
    }
    throw error;
  }

  return countTagBooks(env, source.id);
}

async function mergeTags(
  env: AppEnv["Bindings"],
  names: readonly string[],
  target: string,
  userId: string,
): Promise<number> {
  const [targetId] = await resolveTagIds(env, [target], userId);
  if (!targetId) return 0;

  const all = await env.DB.prepare("SELECT id, name FROM tags").all<{
    id: string;
    name: string;
  }>();
  const byName = new Map(
    all.results.map((tag) => [tag.name.toLowerCase(), tag.id]),
  );

  const sourceIds = new Set<string>();
  for (const name of names) {
    const id = byName.get(name.toLowerCase());
    if (id && id !== targetId) sourceIds.add(id);
  }
  if (sourceIds.size === 0) return countTagBooks(env, targetId);

  const statements: D1PreparedStatement[] = [];
  for (const sourceId of sourceIds) {
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO book_tags (book_id, tag_id, created_at)
         SELECT book_id, ?, created_at FROM book_tags WHERE tag_id = ?`,
      ).bind(targetId, sourceId),
      env.DB.prepare("DELETE FROM book_tags WHERE tag_id = ?").bind(sourceId),
      env.DB.prepare("DELETE FROM tags WHERE id = ?").bind(sourceId),
    );
  }
  await runBatched(env, statements);

  return countTagBooks(env, targetId);
}

async function stripTag(
  env: AppEnv["Bindings"],
  name: string,
): Promise<number> {
  const tag = await env.DB.prepare(
    "SELECT id FROM tags WHERE name = ? COLLATE NOCASE",
  )
    .bind(name)
    .first<{ id: string }>();
  if (!tag) return 0;

  const affected = await countTagBooks(env, tag.id);
  await runBatched(env, [
    env.DB.prepare("DELETE FROM book_tags WHERE tag_id = ?").bind(tag.id),
    env.DB.prepare("DELETE FROM tags WHERE id = ?").bind(tag.id),
  ]);
  return affected;
}

/* ------------------------------------------------------------------------- */
/* Routes                                                                    */
/* ------------------------------------------------------------------------- */

export const adminMetadataRoutes = new Hono<AppEnv>();
adminMetadataRoutes.use("*", resolveSession, requireAuth, requireAdmin);

adminMetadataRoutes.get("/facets", async (c) => {
  const { type } = readQuery<{ type: FacetType }>(c, facetsQuerySchema);
  return ok(c, await loadFacets(c.env, type));
});

adminMetadataRoutes.post("/rename", async (c) => {
  const body = await readJson<z.infer<typeof renameSchema>>(c, renameSchema);
  const env = c.env;

  let updated: number;
  switch (body.type) {
    case "author":
      updated = await renameAuthor(env, body.from, body.to);
      break;
    case "tag":
      updated = await renameTag(env, body.from, body.to);
      break;
    case "series":
    case "publisher":
      updated = await renameScalar(env, scalarColumn(body.type), body.from, body.to);
      break;
  }

  return ok(c, { updated });
});

adminMetadataRoutes.post("/merge", async (c) => {
  const body = await readJson<z.infer<typeof mergeSchema>>(c, mergeSchema);
  const env = c.env;

  let updated: number;
  switch (body.type) {
    case "author":
      updated = await mergeAuthors(env, body.sources, body.target);
      break;
    case "tag":
      updated = await mergeTags(env, body.sources, body.target, c.get("user").id);
      break;
    case "series":
    case "publisher":
      updated = await mergeScalar(env, scalarColumn(body.type), body.sources, body.target);
      break;
  }

  return ok(c, { updated });
});

adminMetadataRoutes.post("/delete", async (c) => {
  const body = await readJson<z.infer<typeof deleteSchema>>(c, deleteSchema);
  const env = c.env;

  let updated: number;
  switch (body.type) {
    case "author":
      updated =
        body.mode === "reassign"
          ? await renameAuthor(env, body.name, body.target!)
          : await stripAuthor(env, body.name);
      break;
    case "tag":
      updated =
        body.mode === "reassign"
          ? await mergeTags(env, [body.name], body.target!, c.get("user").id)
          : await stripTag(env, body.name);
      break;
    case "series":
    case "publisher":
      updated =
        body.mode === "reassign"
          ? await mergeScalar(env, scalarColumn(body.type), [body.name], body.target!)
          : await stripScalar(env, scalarColumn(body.type), body.name);
      break;
  }

  return ok(c, { updated });
});
