/**
 * Library-wide tags.
 *
 *   GET/POST  /api/tags        DELETE /api/tags/:id
 *   PUT       /api/books/:id/tags  (replace the book's full tag set)
 */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, TagDto } from "../types";
import {
  loadTagsForBooks,
  requireBookRow,
  resolveTagIds,
} from "../lib/books";
import { ApiError, isUniqueViolation } from "../lib/errors";
import { created, iso, noContent } from "../lib/response";
import { optionalText, readJson, uniqueStrings } from "../lib/validation";
import { requireAuth, resolveSession } from "../middleware/auth";

interface TagRow {
  id: string;
  name: string;
  color: string | null;
  created_by: string | null;
  created_at: number;
}

interface TagWithCountRow extends TagRow {
  book_count: number;
}

type TagWithCount = TagDto & { bookCount: number };

const createTagSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    color: optionalText(32),
  })
  .strict();

const replaceTagsSchema = z
  .object({
    tags: z.array(z.string().trim().min(1).max(50)).max(50),
  })
  .strict();

function mapTag(row: TagWithCountRow): TagWithCount {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    bookCount: row.book_count,
    createdAt: iso(row.created_at) as string,
  };
}

async function loadTagWithCount(
  env: AppEnv["Bindings"],
  id: string,
): Promise<TagWithCountRow> {
  const row = await env.DB.prepare(
    `SELECT t.id, t.name, t.color, t.created_by, t.created_at,
            (SELECT COUNT(*) FROM book_tags bt WHERE bt.tag_id = t.id) AS book_count
       FROM tags t
      WHERE t.id = ?`,
  )
    .bind(id)
    .first<TagWithCountRow>();
  if (!row) throw new ApiError(404, "TAG_NOT_FOUND", "Tag not found.");
  return row;
}

export const tagRoutes = new Hono<AppEnv>();
tagRoutes.use("*", resolveSession, requireAuth);

tagRoutes.get("/", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT t.id, t.name, t.color, t.created_by, t.created_at,
            (SELECT COUNT(*) FROM book_tags bt WHERE bt.tag_id = t.id) AS book_count
       FROM tags t
      ORDER BY t.name COLLATE NOCASE`,
  ).all<TagWithCountRow>();

  return c.json({ data: rows.results.map(mapTag) }, 200);
});

tagRoutes.post("/", async (c) => {
  const body = await readJson<z.infer<typeof createTagSchema>>(c, createTagSchema);

  const existing = await c.env.DB.prepare(
    `SELECT t.id, t.name, t.color, t.created_by, t.created_at,
            (SELECT COUNT(*) FROM book_tags bt WHERE bt.tag_id = t.id) AS book_count
       FROM tags t
      WHERE t.name = ? COLLATE NOCASE`,
  )
    .bind(body.name)
    .first<TagWithCountRow>();

  if (existing) {
    return c.json({ data: mapTag(existing) }, 200);
  }

  const id = crypto.randomUUID();
  try {
    await c.env.DB.prepare(
      "INSERT INTO tags (id, name, color, created_by, created_at) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(id, body.name, body.color ?? null, c.get("user").id, Date.now())
      .run();
  } catch (error) {
    if (isUniqueViolation(error, "tags")) {
      // A concurrent request created it first; return the winner with 200.
      const row = await c.env.DB.prepare(
        `SELECT t.id, t.name, t.color, t.created_by, t.created_at,
                (SELECT COUNT(*) FROM book_tags bt WHERE bt.tag_id = t.id) AS book_count
           FROM tags t
          WHERE t.name = ? COLLATE NOCASE`,
      )
        .bind(body.name)
        .first<TagWithCountRow>();
      if (row) return c.json({ data: mapTag(row) }, 200);
    }
    throw error;
  }

  const row = await loadTagWithCount(c.env, id);
  return created(c, mapTag(row));
});

tagRoutes.delete("/:id", async (c) => {
  const user = c.get("user");
  const row = await loadTagWithCount(c.env, c.req.param("id"));

  if (row.created_by !== user.id && user.role !== "admin") {
    throw new ApiError(
      403,
      "FORBIDDEN",
      "Only the tag creator or an admin can delete this tag.",
    );
  }

  await c.env.DB.prepare("DELETE FROM tags WHERE id = ?").bind(row.id).run();
  return noContent(c);
});

/* ------------------------------------------------------------------------- */
/* Book tag replacement                                                      */
/* ------------------------------------------------------------------------- */

export const bookTagRoutes = new Hono<AppEnv>();
bookTagRoutes.use("*", resolveSession, requireAuth);

bookTagRoutes.put("/:id/tags", async (c) => {
  const user = c.get("user");
  const bookId = c.req.param("id");
  await requireBookRow(c.env, bookId);

  const body = await readJson<z.infer<typeof replaceTagsSchema>>(
    c,
    replaceTagsSchema,
  );
  const names = uniqueStrings(body.tags);
  const tagIds = await resolveTagIds(c.env, names, user.id);
  const now = Date.now();

  const statements = [
    c.env.DB.prepare("DELETE FROM book_tags WHERE book_id = ?").bind(bookId),
    ...tagIds.map((tagId) =>
      c.env.DB.prepare(
        "INSERT OR IGNORE INTO book_tags (book_id, tag_id, created_at) VALUES (?, ?, ?)",
      ).bind(bookId, tagId, now),
    ),
  ];
  await c.env.DB.batch(statements);

  const tags = (await loadTagsForBooks(c.env, [bookId])).get(bookId) ?? [];
  return c.json({ data: tags }, 200);
});
