/**
 * Author browser and editable metadata overlay.
 *
 * Authors are not a first-class table in book storage: books keep a JSON array
 * of names. This route derives authors from `json_each(books.authors)` and
 * lazily persists an overlay row (`authors`) for bio, sort name, links and a
 * portrait. Rows are keyed by a Worker-normalized `name_key`, so different
 * spellings of the same name collapse together.
 *
 *   GET   /api/authors              — cards: id, name, nameKey, count, bio, photo
 *   GET   /api/authors/:idOrKey     — profile + attributed books
 *   PATCH /api/authors/:idOrKey     — upsert bio/sortName/links/photo
 *   GET   /api/authors/:idOrKey/photo — stream the persisted portrait from R2
 */

import { Hono } from "hono";
import { z } from "zod";
import type {
  AppEnv,
  AuthorDto,
  AuthorRow,
  AuthorSummaryDto,
  BookListRow,
  BookSummaryDto,
} from "../types";
import { cleanupObjects, loadTagsForBooks, mapBookSummary } from "../lib/books";
import { randomUuid } from "../lib/crypto";
import { ApiError, isUniqueViolation } from "../lib/errors";
import { readJson } from "../lib/validation";
import { requireAuth, resolveSession } from "../middleware/auth";

/** Canonical author key: trimmed, whitespace-collapsed, lowercased. */
export function normalizeAuthorName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/** R2 key shape produced by `/api/uploads/presign` for `kind: "author-photo"`. */
const AUTHOR_PHOTO_KEY_RE =
  /^library\/authors\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/photo\.(?:jpg|png|webp)$/i;

const linksSchema = z
  .record(z.string().trim().min(1).max(64), z.string().trim().max(2048))
  .refine((value) => Object.keys(value).length <= 25, {
    message: "At most 25 links are allowed.",
  });

const updateAuthorSchema = z
  .object({
    bio: z.string().trim().max(50_000).nullable().optional(),
    sortName: z.string().trim().max(300).nullable().optional(),
    links: linksSchema.nullable().optional(),
    /** Opaque id from `POST /api/uploads/presign` (kind `author-photo`). */
    photoUploadId: z.string().trim().min(1).max(600).nullable().optional(),
  })
  .strict();

export const authorRoutes = new Hono<AppEnv>();

authorRoutes.use("*", resolveSession, requireAuth);

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

interface AuthorAggregate {
  nameKey: string;
  /** Raw spellings seen in books, with how often each appears. */
  displayCounts: Map<string, number>;
  /** Distinct book ids attributed to this author. */
  bookIds: Set<string>;
}

interface AuthorBookPairRow {
  book_id: string;
  name: string;
}

function authorPhotoUrl(id: string): string {
  return `/api/authors/${encodeURIComponent(id)}/photo`;
}

function pickDisplayName(counts: Map<string, number>): string {
  let best = "";
  let bestCount = -1;
  for (const [name, count] of counts) {
    if (count > bestCount || (count === bestCount && name.localeCompare(best) < 0)) {
      best = name;
      bestCount = count;
    }
  }
  return best;
}

function parseLinks(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string") out[key] = value;
      }
      return out;
    }
  } catch {
    // Fall through to an empty map.
  }
  return {};
}

function imageContentType(key: string): string {
  const ext = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "webp") return "image/webp";
  return "image/jpeg";
}

function isAuthorPhotoKey(value: string): boolean {
  return AUTHOR_PHOTO_KEY_RE.test(value);
}

/** Group `(book, author name)` pairs by normalized key. */
async function loadAuthorAggregates(
  env: AppEnv["Bindings"],
): Promise<Map<string, AuthorAggregate>> {
  const rows = await env.DB.prepare(
    `SELECT b.id AS book_id, je.value AS name
       FROM books b, json_each(b.authors) je
      WHERE je.value IS NOT NULL AND length(trim(je.value)) > 0`,
  ).all<AuthorBookPairRow>();

  const result = new Map<string, AuthorAggregate>();
  for (const row of rows.results) {
    const nameKey = normalizeAuthorName(row.name);
    if (!nameKey) continue;

    let aggregate = result.get(nameKey);
    if (!aggregate) {
      aggregate = { nameKey, displayCounts: new Map(), bookIds: new Set() };
      result.set(nameKey, aggregate);
    }
    aggregate.displayCounts.set(
      row.name,
      (aggregate.displayCounts.get(row.name) ?? 0) + 1,
    );
    aggregate.bookIds.add(row.book_id);
  }
  return result;
}

async function loadAuthorRows(
  env: AppEnv["Bindings"],
): Promise<Map<string, AuthorRow>> {
  const rows = await env.DB.prepare("SELECT * FROM authors").all<AuthorRow>();
  const map = new Map<string, AuthorRow>();
  for (const row of rows.results) map.set(row.name_key, row);
  return map;
}

/** Resolve an author row by its UUID id, then by normalized name key. */
async function findAuthorRow(
  env: AppEnv["Bindings"],
  idOrKey: string,
): Promise<AuthorRow | null> {
  const byId = await env.DB.prepare("SELECT * FROM authors WHERE id = ?")
    .bind(idOrKey)
    .first<AuthorRow>();
  if (byId) return byId;

  return (
    (await env.DB.prepare("SELECT * FROM authors WHERE name_key = ?")
      .bind(normalizeAuthorName(idOrKey))
      .first<AuthorRow>()) ?? null
  );
}

/** Every book attributed to any of the supplied raw author spellings. */
async function loadAuthorBooks(
  env: AppEnv["Bindings"],
  userId: string,
  names: readonly string[],
): Promise<BookSummaryDto[]> {
  if (names.length === 0) return [];

  const placeholders = names.map(() => "?").join(",");
  const rows = await env.DB.prepare(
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
      WHERE EXISTS (
        SELECT 1 FROM json_each(b.authors) je
         WHERE je.value IN (${placeholders})
      )
      ORDER BY b.title COLLATE NOCASE`,
  )
    .bind(userId, ...names)
    .all<BookListRow>();

  const tags = await loadTagsForBooks(
    env,
    rows.results.map((row) => row.id),
  );
  return rows.results.map((row) =>
    mapBookSummary(row, tags.get(row.id) ?? [], true),
  );
}

function mapAuthorDetail(row: AuthorRow): AuthorDto {
  return {
    id: row.id,
    name: row.name,
    nameKey: row.name_key,
    sortName: row.sort_name,
    bio: row.bio,
    photoUrl: row.photo_r2_key ? authorPhotoUrl(row.id) : null,
    links: parseLinks(row.links_json),
  };
}

function authorDto(
  row: AuthorRow | null,
  nameKey: string,
  displayName: string,
): AuthorDto {
  if (row) return mapAuthorDetail(row);
  return {
    id: nameKey,
    name: displayName,
    nameKey,
    sortName: null,
    bio: null,
    photoUrl: null,
    links: {},
  };
}

/** Shape for the GET /api/authors card list. */
function authorSummary(
  aggregate: AuthorAggregate,
  row: AuthorRow | undefined,
): AuthorSummaryDto {
  return {
    id: row?.id ?? aggregate.nameKey,
    name: row?.name ?? pickDisplayName(aggregate.displayCounts),
    nameKey: aggregate.nameKey,
    sortName: row?.sort_name ?? null,
    bookCount: aggregate.bookIds.size,
    bio: row?.bio ?? null,
    photoUrl: row?.photo_r2_key ? authorPhotoUrl(row.id) : null,
  };
}

/** Accept only a server-issued author-photo key that now exists in R2. */
async function resolvePhotoUpload(
  env: AppEnv["Bindings"],
  uploadId: string,
): Promise<string> {
  if (!isAuthorPhotoKey(uploadId)) {
    throw new ApiError(400, "UPLOAD_NOT_FOUND", "The author photo upload was not found.");
  }
  const head = await env.BUCKET.head(uploadId);
  if (!head) {
    throw new ApiError(
      400,
      "UPLOAD_NOT_FOUND",
      "The author photo upload has not been completed.",
    );
  }
  return uploadId;
}

interface PersistAuthorArgs {
  existing: AuthorRow | null;
  name: string;
  nameKey: string;
  bio?: string | null;
  sortName?: string | null;
  links?: Record<string, string> | null;
  /** `undefined` leaves the photo untouched; `null` clears it. */
  photoKey?: string | null;
  now: number;
}

/** Insert a new overlay row or apply the provided fields to an existing one. */
async function persistAuthor(
  env: AppEnv["Bindings"],
  args: PersistAuthorArgs,
): Promise<AuthorRow> {
  const { existing, name, nameKey, now } = args;

  if (existing) {
    const updates: string[] = [];
    const values: Array<string | number | null> = [];
    if (args.bio !== undefined) {
      updates.push("bio = ?");
      values.push(args.bio);
    }
    if (args.sortName !== undefined) {
      updates.push("sort_name = ?");
      values.push(args.sortName);
    }
    if (args.links !== undefined) {
      updates.push("links_json = ?");
      values.push(JSON.stringify(args.links ?? {}));
    }
    if (args.photoKey !== undefined) {
      updates.push("photo_r2_key = ?");
      values.push(args.photoKey);
    }
    updates.push("updated_at = ?");
    values.push(now);

    await env.DB.prepare(
      `UPDATE authors SET ${updates.join(", ")} WHERE id = ?`,
    )
      .bind(...values, existing.id)
      .run();

    const updated = await env.DB.prepare("SELECT * FROM authors WHERE id = ?")
      .bind(existing.id)
      .first<AuthorRow>();
    return updated as AuthorRow;
  }

  const id = randomUuid();
  try {
    await env.DB.prepare(
      `INSERT INTO authors
         (id, name, name_key, sort_name, bio, photo_r2_key, links_json,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        name,
        nameKey,
        args.sortName ?? null,
        args.bio ?? null,
        args.photoKey ?? null,
        JSON.stringify(args.links ?? {}),
        now,
        now,
      )
      .run();

    return (await env.DB.prepare("SELECT * FROM authors WHERE id = ?")
      .bind(id)
      .first<AuthorRow>()) as AuthorRow;
  } catch (error) {
    // A concurrent request may have created the row first; retry as an update.
    if (isUniqueViolation(error, "authors")) {
      const raced = await env.DB.prepare(
        "SELECT * FROM authors WHERE name_key = ?",
      )
        .bind(nameKey)
        .first<AuthorRow>();
      if (raced) return persistAuthor(env, { ...args, existing: raced });
    }
    throw error;
  }
}

/* ------------------------------------------------------------------------- */
/* Routes                                                                    */
/* ------------------------------------------------------------------------- */

authorRoutes.get("/", async (c) => {
  const [aggregates, rows] = await Promise.all([
    loadAuthorAggregates(c.env),
    loadAuthorRows(c.env),
  ]);

  const data: AuthorSummaryDto[] = [];
  for (const aggregate of aggregates.values()) {
    data.push(authorSummary(aggregate, rows.get(aggregate.nameKey)));
  }

  data.sort((a, b) => {
    const left = a.sortName ?? a.name;
    const right = b.sortName ?? b.name;
    const primary = left.localeCompare(right, undefined, { sensitivity: "base" });
    return primary !== 0
      ? primary
      : a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  return c.json({ data }, 200);
});

authorRoutes.get("/:idOrKey", async (c) => {
  const user = c.get("user");
  const idOrKey = c.req.param("idOrKey");

  const row = await findAuthorRow(c.env, idOrKey);
  const nameKey = row?.name_key ?? normalizeAuthorName(idOrKey);

  const aggregates = await loadAuthorAggregates(c.env);
  const aggregate = aggregates.get(nameKey);
  if (!row && !aggregate) {
    throw new ApiError(404, "AUTHOR_NOT_FOUND", "Author not found.");
  }

  const displayName = row?.name ?? pickDisplayName(aggregate!.displayCounts);
  const names = new Set<string>(aggregate ? aggregate.displayCounts.keys() : []);
  if (row) names.add(row.name);

  const books = await loadAuthorBooks(c.env, user.id, [...names]);
  const author = authorDto(row, nameKey, displayName);

  return c.json({ data: { author, books } }, 200);
});

authorRoutes.patch("/:idOrKey", async (c) => {
  const user = c.get("user");
  const idOrKey = c.req.param("idOrKey");
  const body = await readJson<z.infer<typeof updateAuthorSchema>>(c, updateAuthorSchema);

  const row = await findAuthorRow(c.env, idOrKey);
  const nameKey = row?.name_key ?? normalizeAuthorName(idOrKey);
  const aggregates = await loadAuthorAggregates(c.env);
  const aggregate = aggregates.get(nameKey);

  if (!row && !aggregate) {
    throw new ApiError(404, "AUTHOR_NOT_FOUND", "Author not found.");
  }

  const displayName = row?.name ?? pickDisplayName(aggregate!.displayCounts);

  let photoKey: string | null | undefined;
  if (body.photoUploadId !== undefined) {
    photoKey =
      body.photoUploadId === null
        ? null
        : await resolvePhotoUpload(c.env, body.photoUploadId);
  }

  const updated = await persistAuthor(c.env, {
    existing: row,
    name: displayName,
    nameKey,
    bio: body.bio,
    sortName: body.sortName,
    links: body.links,
    photoKey,
    now: Date.now(),
  });

  // Best-effort removal of a replaced portrait (each upload has a unique key).
  if (
    typeof photoKey === "string" &&
    row?.photo_r2_key &&
    row.photo_r2_key !== photoKey
  ) {
    await cleanupObjects(c.env, [row.photo_r2_key]);
  }

  const names = new Set<string>(aggregate ? aggregate.displayCounts.keys() : []);
  names.add(updated.name);
  const books = await loadAuthorBooks(c.env, user.id, [...names]);

  return c.json({ data: { author: mapAuthorDetail(updated), books } }, 200);
});

authorRoutes.get("/:idOrKey/photo", async (c) => {
  const row = await findAuthorRow(c.env, c.req.param("idOrKey"));
  if (!row || !row.photo_r2_key) {
    throw new ApiError(404, "AUTHOR_PHOTO_NOT_FOUND", "This author has no photo.");
  }

  const etag = `"author-${row.id}-${row.updated_at}"`;
  const headers = new Headers({
    "Content-Type": imageContentType(row.photo_r2_key),
    "Cache-Control": "private, max-age=604800",
    ETag: etag,
    Vary: "Cookie",
  });

  const ifNoneMatch = c.req.header("if-none-match");
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, { status: 304, headers });
  }

  const object = await c.env.BUCKET.get(row.photo_r2_key);
  if (!object) {
    throw new ApiError(404, "AUTHOR_PHOTO_NOT_FOUND", "This author has no photo.");
  }

  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { status: 200, headers });
});
