/**
 * Book CRUD, upload commit, covers, and single/bulk download presigning.
 *
 * The Worker never parses or buffers book files: commits verify an R2 HEAD and
 * downloads hand back short-lived presigned GET URLs.
 */

import { Hono } from "hono";
import { z } from "zod";
import type {
  AppEnv,
  BookFormat,
  BookRow,
  UploadIntentRow,
} from "../types";
import {
  cleanupObjects,
  failMismatch,
  getBookDetail,
  listBooks,
  loadTagsForBooks,
  loadUploadIntent,
  mapBookSummary,
  parseBookMetadata,
  resolveTagIds,
} from "../lib/books";
import { isUniqueViolation } from "../lib/errors";
import { ApiError } from "../lib/errors";
import { DEFAULT_LIBRARY_ID, requireLibrary } from "../lib/libraries";
import {
  compileMagicFilter,
  loadOwnedMagicShelf,
  parseStoredMagicFilter,
} from "../lib/magic-filters";
import { validateLockedFields } from "../lib/metadata/fields";
import { maxBookBytes, maxBulkBytes } from "../lib/env";
import { presignR2 } from "../lib/presign";
import { created, iso, paginated } from "../lib/response";
import {
  bookFormatFromKey,
  normalizeContentType,
} from "../lib/storage";
import {
  asciiFilename,
  bookFormatSchema,
  bookListQuerySchema,
  dispositionSchema,
  isbnSchema,
  optionalText,
  readJson,
  readQuery,
  sanitizeFilename,
  uniqueStrings,
} from "../lib/validation";
import { requireAuth, resolveSession } from "../middleware/auth";

const DOWNLOAD_TTL_SECONDS = 5 * 60;

const fileHashSchema = z
  .string()
  .trim()
  .regex(/^[a-fA-F0-9]{64}$/, "Must be a 64-character SHA-256 hex string.")
  .transform((value) => value.toLowerCase())
  .nullable()
  .optional();

const sourceSchema = z
  .object({
    provider: z.enum(["google_books", "open_library", "hardcover", "manual"]),
    id: z.string().trim().max(200).nullable().optional(),
  })
  .strict();

const createBookSchema = z
  .object({
    fileUploadId: z.string().uuid(),
    coverUploadId: z.string().uuid().nullable().optional(),
    title: z.string().trim().min(1).max(500),
    subtitle: optionalText(500),
    authors: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
    isbn: isbnSchema,
    publisher: optionalText(300),
    description: optionalText(50_000),
    publishedDate: optionalText(32),
    language: optionalText(35),
    pageCount: z.number().int().min(0).nullable().optional(),
    series: optionalText(300),
    seriesIndex: z.number().nullable().optional(),
    format: bookFormatSchema,
    libraryId: z.string().uuid("libraryId must be a valid UUID.").optional(),
    contentType: z.string().trim().min(1).max(200),
    originalFilename: z.string().trim().min(1).max(255),
    fileSize: z.number().int().positive(),
    fileHash: fileHashSchema,
    source: sourceSchema.optional(),
    tags: z.array(z.string().trim().min(1).max(50)).max(50).optional(),
    shelfIds: z.array(z.string().uuid()).max(100).optional(),
  })
  .strict();

const updateBookSchema = z
  .object({
    title: z.string().trim().min(1).max(500).optional(),
    subtitle: optionalText(500),
    authors: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    isbn: isbnSchema,
    publisher: optionalText(300),
    description: optionalText(50_000),
    publishedDate: optionalText(32),
    language: optionalText(35),
    pageCount: z.number().int().min(0).nullable().optional(),
    series: optionalText(300),
    seriesIndex: z.number().nullable().optional(),
    libraryId: z.string().uuid("libraryId must be a valid UUID.").optional(),
    tags: z.array(z.string().trim().min(1).max(50)).max(50).optional(),
    shelfIds: z.array(z.string().uuid()).max(100).optional(),
    coverUploadId: z.string().uuid().nullable().optional(),
    /** Metadata field names to pin against automatic overwrites. */
    lockedFields: z.array(z.string().trim().min(1).max(50)).max(25).optional(),
    source: sourceSchema.optional(),
    /** Shallow-merged into the stored `metadata` JSON object. */
    metadata: z.record(z.unknown()).optional(),
  })
  .strict();

const manifestSchema = z
  .object({
    bookIds: z.array(z.string().uuid()).min(1).max(100),
    disposition: dispositionSchema.optional(),
  })
  .strict();

export const bookRoutes = new Hono<AppEnv>();

bookRoutes.use("*", resolveSession, requireAuth);

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

function parseAuthors(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function downloadFilename(book: BookRow): string {
  const authors = parseAuthors(book.authors);
  const base = authors.length > 0 ? `${book.title} - ${authors[0]}` : book.title;
  return `${sanitizeFilename(base, "book").slice(0, 175)}.${book.format}`;
}

function contentDisposition(
  disposition: "attachment" | "inline",
  filename: string,
): string {
  return `${disposition}; filename="${asciiFilename(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

async function signDownload(
  env: AppEnv["Bindings"],
  book: BookRow,
  disposition: "attachment" | "inline",
) {
  const filename = downloadFilename(book);
  const url = await presignR2(env, {
    method: "GET",
    key: book.file_r2_key,
    expiresIn: DOWNLOAD_TTL_SECONDS,
    responseContentType: book.content_type,
    responseContentDisposition: contentDisposition(disposition, filename),
  });
  return {
    url,
    expiresAt: iso(Date.now() + DOWNLOAD_TTL_SECONDS * 1000) as string,
    filename,
    contentType: book.content_type,
    size: book.file_size,
  };
}

async function getBookRow(env: AppEnv["Bindings"], id: string): Promise<BookRow> {
  const row = await env.DB.prepare("SELECT * FROM books WHERE id = ?")
    .bind(id)
    .first<BookRow>();
  if (!row) throw new ApiError(404, "BOOK_NOT_FOUND", "Book not found.");
  return row;
}

/* ------------------------------------------------------------------------- */
/* List and commit                                                           */
/* ------------------------------------------------------------------------- */

bookRoutes.get("/", async (c) => {
  const user = c.get("user");
  const query = readQuery<z.infer<typeof bookListQuerySchema>>(c, bookListQuerySchema);
  const page = query.page ?? 1;
  const perPage = query.per_page ?? 24;
  const includeProgress =
    query.progress === undefined ? true : query.progress === "true" || query.progress === "1";

  const formats = query.format
    ? (query.format
        .split(",")
        .map((value) => value.trim().toLowerCase())
        .filter((value): value is BookFormat =>
          value === "epub" || value === "pdf" || value === "cbz",
        ))
    : undefined;

  // Compile an owned magic shelf filter, if requested, into bound SQL.
  let extraFilters: Array<{ clause: string; params: Array<string | number> }> |
    undefined;
  if (query.magicShelfId) {
    const shelf = await loadOwnedMagicShelf(c.env, user.id, query.magicShelfId);
    const filter = parseStoredMagicFilter(shelf.filter_json);
    extraFilters = [compileMagicFilter(filter, user.id)];
  }

  const { rows, total } = await listBooks(c.env, user.id, {
    q: query.q,
    shelfId: query.shelfId,
    tag: query.tag,
    libraryId: query.libraryId,
    includeLibraryChildren:
      query.includeChildren === "true" || query.includeChildren === "1",
    formats,
    missingCover: query.missingCover === "true" || query.missingCover === "1",
    missingDescription:
      query.missingDescription === "true" || query.missingDescription === "1",
    series: query.series,
    extraFilters,
    sort: query.sort,
    order: query.order,
    page,
    perPage,
    includeProgress,
  });

  const tags = await loadTagsForBooks(c.env, rows.map((row) => row.id));
  const data = rows.map((row) =>
    mapBookSummary(row, tags.get(row.id) ?? [], includeProgress),
  );

  return paginated(c, data, page, perPage, total);
});

bookRoutes.post("/", async (c) => {
  const user = c.get("user");
  const body = await readJson<z.infer<typeof createBookSchema>>(c, createBookSchema);

  if (body.fileSize > maxBookBytes(c.env)) {
    throw new ApiError(413, "FILE_TOO_LARGE", "Book file exceeds the maximum size.");
  }

  const fileIntent = await loadUploadIntent(
    c.env,
    body.fileUploadId,
    user.id,
    "book",
    "fileUploadId",
  );

  const keyFormat = bookFormatFromKey(fileIntent.r2_key);
  if (
    keyFormat !== body.format ||
    normalizeContentType(fileIntent.content_type) !== normalizeContentType(body.contentType) ||
    fileIntent.expected_size !== body.fileSize
  ) {
    await failMismatch(c.env, [fileIntent.r2_key]);
  }

  let coverIntent: UploadIntentRow | null = null;
  if (body.coverUploadId) {
    coverIntent = await loadUploadIntent(
      c.env,
      body.coverUploadId,
      user.id,
      "cover",
      "coverUploadId",
    );
    if (coverIntent.book_id !== fileIntent.book_id) {
      await failMismatch(c.env, [fileIntent.r2_key, coverIntent.r2_key]);
    }
  }

  const fileHead = await c.env.BUCKET.head(fileIntent.r2_key);
  if (!fileHead || fileHead.size !== fileIntent.expected_size) {
    await failMismatch(c.env, [fileIntent.r2_key, coverIntent?.r2_key]);
  }

  let coverHead: R2Object | null = null;
  if (coverIntent) {
    coverHead = await c.env.BUCKET.head(coverIntent.r2_key);
    if (!coverHead || coverHead.size !== coverIntent.expected_size) {
      await failMismatch(c.env, [fileIntent.r2_key, coverIntent.r2_key]);
    }
  }

  if (body.fileHash) {
    const duplicate = await c.env.DB.prepare(
      "SELECT id FROM books WHERE file_hash = ?",
    )
      .bind(body.fileHash)
      .first<{ id: string }>();
    if (duplicate) {
      throw new ApiError(409, "DUPLICATE_FILE", "A book with this file already exists.", {
        existingBookId: duplicate.id,
      });
    }
  }

  const shelfIds = [...new Set(body.shelfIds ?? [])];
  if (shelfIds.length > 0) {
    const placeholders = shelfIds.map(() => "?").join(",");
    const owned = await c.env.DB.prepare(
      `SELECT id FROM shelves WHERE user_id = ? AND id IN (${placeholders})`,
    )
      .bind(user.id, ...shelfIds)
      .all<{ id: string }>();
    if (owned.results.length !== shelfIds.length) {
      throw new ApiError(403, "SHELF_FORBIDDEN", "One or more shelves are not yours.");
    }
  }

  const tagIds = await resolveTagIds(c.env, uniqueStrings(body.tags ?? []), user.id);
  const bookId = fileIntent.book_id;
  const now = Date.now();

  const libraryId = body.libraryId ?? DEFAULT_LIBRARY_ID;
  await requireLibrary(c.env, libraryId);

  const insertBook = c.env.DB.prepare(
    `INSERT INTO books
       (id, title, subtitle, authors, isbn, publisher, description, published_date,
        language, page_count, series, series_index, cover_r2_key, cover_content_type,
        cover_size, file_r2_key, original_filename, format, content_type, file_size,
        file_hash, uploaded_by, source_provider, source_id, metadata, library_id,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    bookId,
    body.title,
    body.subtitle ?? null,
    JSON.stringify(body.authors),
    body.isbn ?? null,
    body.publisher ?? null,
    body.description ?? null,
    body.publishedDate ?? null,
    body.language ?? null,
    body.pageCount ?? null,
    body.series ?? null,
    body.seriesIndex ?? null,
    coverIntent?.r2_key ?? null,
    coverIntent?.content_type ?? null,
    coverHead?.size ?? null,
    fileIntent.r2_key,
    body.originalFilename,
    body.format,
    fileIntent.content_type,
    fileHead!.size,
    body.fileHash ?? null,
    user.id,
    body.source?.provider ?? null,
    body.source?.id ?? null,
    "{}",
    libraryId,
    now,
    now,
  );

  const statements: D1PreparedStatement[] = [insertBook];
  for (const tagId of tagIds) {
    statements.push(
      c.env.DB.prepare("INSERT OR IGNORE INTO book_tags (book_id, tag_id) VALUES (?, ?)").bind(
        bookId,
        tagId,
      ),
    );
  }
  shelfIds.forEach((shelfId, index) => {
    statements.push(
      c.env.DB.prepare(
        "INSERT OR IGNORE INTO book_shelves (book_id, shelf_id, position) VALUES (?, ?, ?)",
      ).bind(bookId, shelfId, index),
    );
  });
  statements.push(
    c.env.DB.prepare(
      "UPDATE upload_intents SET status = 'committed', committed_at = ? WHERE id = ?",
    ).bind(now, fileIntent.id),
  );
  if (coverIntent) {
    statements.push(
      c.env.DB.prepare(
        "UPDATE upload_intents SET status = 'committed', committed_at = ? WHERE id = ?",
      ).bind(now, coverIntent.id),
    );
  }

  try {
    await c.env.DB.batch(statements);
  } catch (error) {
    if (isUniqueViolation(error, "books.file_hash")) {
      throw new ApiError(409, "DUPLICATE_FILE", "A book with this file already exists.");
    }
    throw error;
  }

  const detail = await getBookDetail(c.env, user.id, bookId);
  return created(c, detail);
});

/* ------------------------------------------------------------------------- */
/* Detail, update, delete                                                    */
/* ------------------------------------------------------------------------- */

bookRoutes.get("/:id", async (c) => {
  const detail = await getBookDetail(c.env, c.get("user").id, c.req.param("id"));
  return c.json({ data: detail }, 200);
});

bookRoutes.patch("/:id", async (c) => {
  const user = c.get("user");
  const bookId = c.req.param("id");
  const book = await getBookRow(c.env, bookId);
  const body = await readJson<z.infer<typeof updateBookSchema>>(c, updateBookSchema);
  const now = Date.now();

  const canManageCover = book.uploaded_by === user.id || user.role === "admin";
  const statements: D1PreparedStatement[] = [];
  const updates: string[] = [];
  const params: Array<string | number | null> = [];

  if (body.title !== undefined) {
    updates.push("title = ?");
    params.push(body.title);
  }
  if (body.subtitle !== undefined) {
    updates.push("subtitle = ?");
    params.push(body.subtitle);
  }
  if (body.authors !== undefined) {
    updates.push("authors = ?");
    params.push(JSON.stringify(body.authors));
  }
  if (body.isbn !== undefined) {
    updates.push("isbn = ?");
    params.push(body.isbn);
  }
  if (body.publisher !== undefined) {
    updates.push("publisher = ?");
    params.push(body.publisher);
  }
  if (body.description !== undefined) {
    updates.push("description = ?");
    params.push(body.description);
  }
  if (body.publishedDate !== undefined) {
    updates.push("published_date = ?");
    params.push(body.publishedDate);
  }
  if (body.language !== undefined) {
    updates.push("language = ?");
    params.push(body.language);
  }
  if (body.pageCount !== undefined) {
    updates.push("page_count = ?");
    params.push(body.pageCount);
  }
  if (body.series !== undefined) {
    updates.push("series = ?");
    params.push(body.series);
  }
  if (body.seriesIndex !== undefined) {
    updates.push("series_index = ?");
    params.push(body.seriesIndex);
  }
  if (body.libraryId !== undefined) {
    await requireLibrary(c.env, body.libraryId);
    updates.push("library_id = ?");
    params.push(body.libraryId);
  }
  if (body.lockedFields !== undefined) {
    updates.push("locked_fields = ?");
    params.push(JSON.stringify(validateLockedFields(body.lockedFields)));
  }
  if (body.source !== undefined) {
    updates.push("source_provider = ?", "source_id = ?");
    params.push(body.source.provider, body.source.id ?? null);
  }
  if (body.metadata !== undefined) {
    const merged = { ...parseBookMetadata(book.metadata), ...body.metadata };
    updates.push("metadata = ?");
    params.push(JSON.stringify(merged));
  }

  let oldCoverKey: string | null = null;

  if (body.coverUploadId !== undefined) {
    if (!canManageCover) {
      throw new ApiError(403, "FORBIDDEN", "Only the uploader or an admin can change the cover.");
    }

    if (body.coverUploadId === null) {
      oldCoverKey = book.cover_r2_key;
      updates.push("cover_r2_key = NULL", "cover_content_type = NULL", "cover_size = NULL");
    } else {
      const intent = await loadUploadIntent(
        c.env,
        body.coverUploadId,
        user.id,
        "cover",
        "coverUploadId",
      );
      if (intent.book_id !== book.id) {
        await failMismatch(c.env, [intent.r2_key]);
      }
      const head = await c.env.BUCKET.head(intent.r2_key);
      if (!head || head.size !== intent.expected_size) {
        await failMismatch(c.env, [intent.r2_key]);
      }
      if (book.cover_r2_key && book.cover_r2_key !== intent.r2_key) {
        oldCoverKey = book.cover_r2_key;
      }
      updates.push("cover_r2_key = ?", "cover_content_type = ?", "cover_size = ?");
      params.push(intent.r2_key, intent.content_type, head!.size);
      statements.push(
        c.env.DB.prepare(
          "UPDATE upload_intents SET status = 'committed', committed_at = ? WHERE id = ?",
        ).bind(now, intent.id),
      );
    }
  }

  const touched = Object.keys(body).length > 0;
  if (touched) {
    updates.push("updated_at = ?");
    params.push(now);
  }

  if (updates.length > 0) {
    statements.unshift(
      c.env.DB.prepare(`UPDATE books SET ${updates.join(", ")} WHERE id = ?`).bind(
        ...params,
        book.id,
      ),
    );
  }

  if (body.tags !== undefined) {
    const tagIds = await resolveTagIds(c.env, uniqueStrings(body.tags), user.id);
    statements.push(
      c.env.DB.prepare("DELETE FROM book_tags WHERE book_id = ?").bind(book.id),
    );
    for (const tagId of tagIds) {
      statements.push(
        c.env.DB.prepare(
          "INSERT OR IGNORE INTO book_tags (book_id, tag_id) VALUES (?, ?)",
        ).bind(book.id, tagId),
      );
    }
  }

  if (body.shelfIds !== undefined) {
    const shelfIds = [...new Set(body.shelfIds)];
    if (shelfIds.length > 0) {
      const placeholders = shelfIds.map(() => "?").join(",");
      const owned = await c.env.DB.prepare(
        `SELECT id FROM shelves WHERE user_id = ? AND id IN (${placeholders})`,
      )
        .bind(user.id, ...shelfIds)
        .all<{ id: string }>();
      if (owned.results.length !== shelfIds.length) {
        throw new ApiError(403, "SHELF_FORBIDDEN", "One or more shelves are not yours.");
      }
    }
    statements.push(
      c.env.DB.prepare(
        "DELETE FROM book_shelves WHERE book_id = ? AND shelf_id IN (SELECT id FROM shelves WHERE user_id = ?)",
      ).bind(book.id, user.id),
    );
    shelfIds.forEach((shelfId, index) => {
      statements.push(
        c.env.DB.prepare(
          "INSERT OR IGNORE INTO book_shelves (book_id, shelf_id, position) VALUES (?, ?, ?)",
        ).bind(book.id, shelfId, index),
      );
    });
  }

  if (statements.length > 0) {
    await c.env.DB.batch(statements);
  }

  if (oldCoverKey) {
    await cleanupObjects(c.env, [oldCoverKey]);
  }

  const detail = await getBookDetail(c.env, user.id, book.id);
  return c.json({ data: detail }, 200);
});

bookRoutes.delete("/:id", async (c) => {
  const user = c.get("user");
  const book = await getBookRow(c.env, c.req.param("id"));

  if (book.uploaded_by !== user.id && user.role !== "admin") {
    throw new ApiError(403, "FORBIDDEN", "Only the uploader or an admin can delete this book.");
  }

  await c.env.DB.prepare("DELETE FROM books WHERE id = ?").bind(book.id).run();
  await cleanupObjects(c.env, [book.file_r2_key, book.cover_r2_key]);
  return c.body(null, 204);
});

/* ------------------------------------------------------------------------- */
/* Cover and downloads                                                       */
/* ------------------------------------------------------------------------- */

bookRoutes.get("/:id/cover", async (c) => {
  const book = await getBookRow(c.env, c.req.param("id"));
  if (!book.cover_r2_key) {
    throw new ApiError(404, "COVER_NOT_FOUND", "This book has no cover.");
  }

  const etag = `"${book.id}-${book.updated_at}"`;
  const headers = new Headers({
    "Content-Type": book.cover_content_type ?? "application/octet-stream",
    "Cache-Control": "private, max-age=604800",
    ETag: etag,
    Vary: "Cookie",
  });

  const ifNoneMatch = c.req.header("if-none-match");
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, { status: 304, headers });
  }

  const object = await c.env.BUCKET.get(book.cover_r2_key);
  if (!object) {
    throw new ApiError(404, "COVER_NOT_FOUND", "This book has no cover.");
  }

  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { status: 200, headers });
});

bookRoutes.get("/:id/download", async (c) => {
  const book = await getBookRow(c.env, c.req.param("id"));
  const disposition =
    c.req.query("disposition") === "inline" ? ("inline" as const) : ("attachment" as const);

  const payload = await signDownload(c.env, book, disposition);
  return c.json({ data: payload }, 200);
});

bookRoutes.post("/download-manifest", async (c) => {
  const body = await readJson<z.infer<typeof manifestSchema>>(c, manifestSchema);
  const disposition = body.disposition ?? "attachment";
  const ids = [...new Set(body.bookIds)];

  const placeholders = ids.map(() => "?").join(",");
  const rows = await c.env.DB.prepare(
    `SELECT * FROM books WHERE id IN (${placeholders})`,
  )
    .bind(...ids)
    .all<BookRow>();

  const found = new Map(rows.results.map((row) => [row.id, row]));
  const missingIds = ids.filter((id) => !found.has(id));
  if (missingIds.length > 0) {
    throw new ApiError(404, "BOOKS_NOT_FOUND", "One or more books were not found.", {
      missingIds,
    });
  }

  const ordered = ids.map((id) => found.get(id)!);
  const totalSize = ordered.reduce((sum, row) => sum + row.file_size, 0);
  if (totalSize > maxBulkBytes(c.env)) {
    throw new ApiError(413, "BULK_TOO_LARGE", "The selected books exceed the bulk size limit.");
  }

  const files = await Promise.all(
    ordered.map(async (row) => ({
      bookId: row.id,
      title: row.title,
      ...(await signDownload(c.env, row, disposition)),
    })),
  );

  return c.json({ data: { files, totalSize } }, 200);
});
