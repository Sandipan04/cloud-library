/**
 * Book queries and API mapping shared by the books and shelves routes.
 *
 * Rows are read with bound parameters only; the caller's identity is always
 * passed separately so progress/shelves are scoped to that user.
 */

import type {
  BookDto,
  BookFormat,
  BookListRow,
  BookRow,
  BookSummaryDto,
  Env,
  ProgressRow,
  ReadingProgressDto,
  ShelfSummaryDto,
  TagDto,
  TagJoinRow,
  UploadIntentRow,
} from "../types";
import { randomUuid } from "./crypto";
import { ApiError } from "./errors";
import { parseLockedFields } from "./metadata/fields";
import { iso } from "./response";
import { escapeLike } from "./validation";

export function coverUrlFor(book: Pick<BookRow, "id" | "cover_r2_key">): string | null {
  return book.cover_r2_key ? `/api/books/${book.id}/cover` : null;
}

/** Load a book row or throw the standard 404. Shared by Slice 2 routes. */
export async function requireBookRow(env: Env, id: string): Promise<BookRow> {
  const row = await env.DB.prepare("SELECT * FROM books WHERE id = ?")
    .bind(id)
    .first<BookRow>();
  if (!row) throw new ApiError(404, "BOOK_NOT_FOUND", "Book not found.");
  return row;
}

/** Parse the JSON `authors` column into a string list (tolerant of bad data). */
export function parseBookAuthors(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function mapProgress(row: ProgressRow): ReadingProgressDto {
  return {
    bookId: row.book_id,
    location: row.location,
    locationType: row.location_type,
    page: row.page,
    percentage: row.percentage,
    lastReadAt: iso(row.last_read_at) as string,
    updatedAt: iso(row.updated_at) as string,
    device: row.device,
  };
}

function mapListProgress(row: BookListRow): ReadingProgressDto | null {
  if (!row.progress_user_id) return null;
  return {
    bookId: row.id,
    location: row.progress_location,
    locationType: (row.progress_location_type ?? "page") as "page" | "cfi",
    page: row.progress_page,
    percentage: row.progress_percentage ?? 0,
    lastReadAt: iso(row.progress_last_read_at) as string,
    updatedAt: iso(row.progress_updated_at) as string,
    device: row.progress_device,
  };
}

function parseAuthors(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function mapBookSummary(
  row: BookListRow | BookRow,
  tags: TagDto[],
  includeProgress: boolean,
): BookSummaryDto {
  const listRow = row as BookListRow;
  return {
    id: row.id,
    title: row.title,
    subtitle: row.subtitle,
    authors: parseAuthors(row.authors),
    isbn: row.isbn,
    publisher: row.publisher,
    format: row.format,
    fileSize: row.file_size,
    coverUrl: coverUrlFor(row),
    series: row.series,
    seriesIndex: row.series_index,
    tags,
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
    uploadedBy: row.uploaded_by,
    libraryId: row.library_id,
    lockedFields: parseLockedFields(row.locked_fields),
    progress: includeProgress ? mapListProgress(listRow) : null,
  };
}

export async function loadTagsForBooks(
  env: Env,
  bookIds: readonly string[],
): Promise<Map<string, TagDto[]>> {
  const result = new Map<string, TagDto[]>();
  if (bookIds.length === 0) return result;

  const placeholders = bookIds.map(() => "?").join(",");
  const rows = await env.DB.prepare(
    `SELECT bt.book_id, t.id, t.name, t.color, t.created_at
       FROM book_tags bt
       JOIN tags t ON t.id = bt.tag_id
      WHERE bt.book_id IN (${placeholders})
      ORDER BY t.name COLLATE NOCASE`,
  )
    .bind(...bookIds)
    .all<TagJoinRow>();

  for (const row of rows.results) {
    const list = result.get(row.book_id) ?? [];
    list.push({
      id: row.id,
      name: row.name,
      color: row.color,
      createdAt: iso(row.created_at) as string,
    });
    result.set(row.book_id, list);
  }
  return result;
}

/** Create missing tags (library-wide) and return their ids in input order. */
export async function resolveTagIds(
  env: Env,
  names: readonly string[],
  userId: string,
): Promise<string[]> {
  const ids: string[] = [];
  for (const name of names) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO tags (id, name, created_by) VALUES (?, ?, ?)",
    )
      .bind(randomUuid(), name, userId)
      .run();
    const row = await env.DB.prepare(
      "SELECT id FROM tags WHERE name = ? COLLATE NOCASE",
    )
      .bind(name)
      .first<{ id: string }>();
    if (row) ids.push(row.id);
  }
  return ids;
}

/* ------------------------------------------------------------------------- */
/* Upload intents (shared by the books and metadata routes)                   */
/* ------------------------------------------------------------------------- */

/** Best-effort delete of R2 objects; never throws. */
export async function cleanupObjects(
  env: Env,
  keys: ReadonlyArray<string | null | undefined>,
): Promise<void> {
  const present = keys.filter((key): key is string => Boolean(key));
  if (present.length === 0) return;
  try {
    await env.BUCKET.delete(present);
  } catch {
    // Best-effort cleanup.
  }
}

/** Load a pending upload intent owned by the caller, or throw a typed error. */
export async function loadUploadIntent(
  env: Env,
  uploadId: string,
  userId: string,
  kind: "book" | "cover",
  field: string,
): Promise<UploadIntentRow> {
  const intent = await env.DB.prepare("SELECT * FROM upload_intents WHERE id = ?")
    .bind(uploadId)
    .first<UploadIntentRow>();

  if (!intent || intent.user_id !== userId) {
    throw new ApiError(404, "UPLOAD_NOT_FOUND", "Upload not found.");
  }
  if (intent.kind !== kind) {
    throw new ApiError(422, "VALIDATION_ERROR", "One or more fields are invalid.", [
      { field, message: `Upload must be of kind "${kind}".` },
    ]);
  }
  if (intent.status !== "pending") {
    throw new ApiError(409, "UPLOAD_MISMATCH", "This upload has already been used.");
  }
  if (intent.expires_at <= Date.now()) {
    throw new ApiError(400, "UPLOAD_EXPIRED", "The upload has expired. Please upload again.");
  }
  return intent;
}

/** Clean up mismatched objects, then throw the standard 409. */
export async function failMismatch(
  env: Env,
  keys: ReadonlyArray<string | null | undefined>,
): Promise<never> {
  await cleanupObjects(env, keys);
  throw new ApiError(
    409,
    "UPLOAD_MISMATCH",
    "The uploaded file does not match its upload intent.",
  );
}

/** Parse the JSON `metadata` column into a plain object (tolerant of bad data). */
export function parseBookMetadata(
  raw: string | null | undefined,
): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------------- */
/* Listing                                                                   */
/* ------------------------------------------------------------------------- */

export type BookSort =
  | "added"
  | "title"
  | "author"
  | "last_read"
  | "file_size"
  | "series_index";

export interface BookListOptions {
  q?: string;
  shelfId?: string;
  tag?: string;
  libraryId?: string;
  /** When set, `libraryId` also matches books in its direct children. */
  includeLibraryChildren?: boolean;
  formats?: BookFormat[];
  /** Only books without a cover image. */
  missingCover?: boolean;
  /** Only books without a description. */
  missingDescription?: boolean;
  /** Exact (case-insensitive) series name filter. */
  series?: string;
  /**
   * Pre-compiled, already-parameterized filter fragments (e.g. a magic shelf).
   * Appended with AND; the caller must only supply fragments built by trusted
   * code such as `lib/magic-filters.ts`.
   */
  extraFilters?: ReadonlyArray<{
    clause: string;
    params: ReadonlyArray<string | number>;
  }>;
  sort?: BookSort;
  order?: "asc" | "desc";
  page: number;
  perPage: number;
  includeProgress: boolean;
}

export interface BookListResult {
  rows: BookListRow[];
  total: number;
}

function buildFilters(
  userId: string,
  options: BookListOptions,
): { clause: string; params: Array<string | number> } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (options.q) {
    const like = `%${escapeLike(options.q)}%`;
    clauses.push(
      `(b.title LIKE ? ESCAPE '\\'
        OR b.authors LIKE ? ESCAPE '\\'
        OR IFNULL(b.isbn, '') LIKE ? ESCAPE '\\'
        OR IFNULL(b.publisher, '') LIKE ? ESCAPE '\\'
        OR IFNULL(b.series, '') LIKE ? ESCAPE '\\'
        OR IFNULL(b.description, '') LIKE ? ESCAPE '\\')`,
    );
    params.push(like, like, like, like, like, like);
  }

  if (options.shelfId) {
    clauses.push(
      `EXISTS (
         SELECT 1 FROM book_shelves bs
         JOIN shelves s ON s.id = bs.shelf_id
         WHERE bs.book_id = b.id AND bs.shelf_id = ? AND s.user_id = ?
       )`,
    );
    params.push(options.shelfId, userId);
  }

  if (options.libraryId) {
    if (options.includeLibraryChildren) {
      clauses.push(
        `(b.library_id = ?
          OR b.library_id IN (SELECT id FROM libraries WHERE parent_id = ?))`,
      );
      params.push(options.libraryId, options.libraryId);
    } else {
      clauses.push("b.library_id = ?");
      params.push(options.libraryId);
    }
  }

  if (options.tag) {
    clauses.push(
      `EXISTS (
         SELECT 1 FROM book_tags bt
         JOIN tags t ON t.id = bt.tag_id
         WHERE bt.book_id = b.id AND (t.id = ? OR t.name = ? COLLATE NOCASE)
       )`,
    );
    params.push(options.tag, options.tag);
  }

  if (options.formats && options.formats.length > 0) {
    clauses.push(`b.format IN (${options.formats.map(() => "?").join(",")})`);
    params.push(...options.formats);
  }

  if (options.missingCover) {
    clauses.push("b.cover_r2_key IS NULL");
  }

  if (options.missingDescription) {
    clauses.push("(b.description IS NULL OR length(trim(b.description)) = 0)");
  }

  if (options.series) {
    clauses.push("b.series = ? COLLATE NOCASE");
    params.push(options.series);
  }

  for (const extra of options.extraFilters ?? []) {
    if (!extra.clause) continue;
    clauses.push(`(${extra.clause})`);
    params.push(...extra.params);
  }

  return {
    clause: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

function orderClause(options: BookListOptions): string {
  const direction = options.order === "asc" ? "ASC" : "DESC";
  switch (options.sort ?? "added") {
    case "title":
      return `b.title COLLATE NOCASE ${direction}, b.created_at DESC`;
    case "author":
      return `b.authors COLLATE NOCASE ${direction}, b.title COLLATE NOCASE ASC`;
    case "file_size":
      return `b.file_size ${direction}, b.created_at DESC`;
    case "series_index": {
      // Series detail always walks the reading order: ascending, NULLs last.
      const seriesOrder = options.order === "desc" ? "DESC" : "ASC";
      return `(b.series_index IS NULL) ASC, b.series_index ${seriesOrder}, b.title COLLATE NOCASE ASC`;
    }
    case "last_read":
      return `(p.last_read_at IS NULL) ASC, p.last_read_at ${direction}, b.created_at DESC`;
    case "added":
    default:
      return `b.created_at ${direction}`;
  }
}

export async function listBooks(
  env: Env,
  userId: string,
  options: BookListOptions,
): Promise<BookListResult> {
  const { clause, params } = buildFilters(userId, options);
  const offset = (options.page - 1) * options.perPage;

  const rowsResult = await env.DB.prepare(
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
       ${clause}
       ORDER BY ${orderClause(options)}
       LIMIT ? OFFSET ?`,
  )
    .bind(userId, ...params, options.perPage, offset)
    .all<BookListRow>();

  const countRow = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM books b ${clause}`,
  )
    .bind(...params)
    .first<{ total: number }>();

  return { rows: rowsResult.results, total: countRow?.total ?? 0 };
}

/* ------------------------------------------------------------------------- */
/* Detail                                                                    */
/* ------------------------------------------------------------------------- */

export async function getBookDetail(
  env: Env,
  userId: string,
  bookId: string,
): Promise<BookDto> {
  const row = await env.DB.prepare("SELECT * FROM books WHERE id = ?")
    .bind(bookId)
    .first<BookRow>();
  if (!row) throw new ApiError(404, "BOOK_NOT_FOUND", "Book not found.");

  const tags = (await loadTagsForBooks(env, [bookId])).get(bookId) ?? [];

  const shelfRows = await env.DB.prepare(
    `SELECT s.id, s.name
       FROM shelves s
       JOIN book_shelves bs ON bs.shelf_id = s.id
      WHERE bs.book_id = ? AND s.user_id = ?
      ORDER BY s.position, s.name COLLATE NOCASE`,
  )
    .bind(bookId, userId)
    .all<ShelfSummaryDto>();

  const counts = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM bookmarks WHERE book_id = ? AND user_id = ?)   AS bookmarks,
       (SELECT COUNT(*) FROM annotations WHERE book_id = ? AND user_id = ?) AS annotations`,
  )
    .bind(bookId, userId, bookId, userId)
    .first<{ bookmarks: number; annotations: number }>();

  const progressRow = await env.DB.prepare(
    "SELECT * FROM reading_progress WHERE book_id = ? AND user_id = ?",
  )
    .bind(bookId, userId)
    .first<ProgressRow>();

  const summary = mapBookSummary(row, tags, false);

  return {
    ...summary,
    description: row.description,
    publishedDate: row.published_date,
    language: row.language,
    pageCount: row.page_count,
    contentType: row.content_type,
    originalFilename: row.original_filename,
    fileHash: row.file_hash,
    sourceProvider: row.source_provider,
    sourceId: row.source_id,
    shelves: shelfRows.results,
    bookmarkCount: counts?.bookmarks ?? 0,
    annotationCount: counts?.annotations ?? 0,
    progress: progressRow ? mapProgress(progressRow) : null,
  };
}
