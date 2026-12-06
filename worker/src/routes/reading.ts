/**
 * Reading progress and "continue reading" endpoints.
 *
 *   GET/PATCH /api/books/:id/progress  — per-user progress with last-write-wins
 *   GET       /api/reading/continue    — most recently read, unfinished books
 */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, BookRow, Env, ProgressRow } from "../types";
import {
  loadTagsForBooks,
  mapBookSummary,
  mapProgress,
  requireBookRow,
} from "../lib/books";
import { randomUuid } from "../lib/crypto";
import { ApiError, validationError } from "../lib/errors";
import { readJson, readQuery } from "../lib/validation";
import { requireAuth, resolveSession } from "../middleware/auth";

const progressPatchSchema = z
  .object({
    location: z.string().trim().max(2_000).nullable().optional(),
    locationType: z.enum(["page", "cfi"]).optional(),
    page: z.number().int().min(0).nullable().optional(),
    percentage: z.number().finite().optional(),
    clientUpdatedAt: z.number().int().nonnegative().optional(),
    device: z.string().trim().max(120).nullable().optional(),
  })
  .strict();

const continueQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional(),
  includeCompleted: z.enum(["true", "false", "1", "0"]).optional(),
});

/** Clamp to 0–100 and round to two decimals for storage stability. */
function clampPercentage(value: number): number {
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 100) / 100;
}

function isTruthy(value: string | undefined): boolean {
  return value === "true" || value === "1";
}

export const readingProgressRoutes = new Hono<AppEnv>();

readingProgressRoutes.use("*", resolveSession, requireAuth);

readingProgressRoutes.get("/:id/progress", async (c) => {
  const user = c.get("user");
  const bookId = c.req.param("id");
  await requireBookRow(c.env, bookId);

  const row = await c.env.DB.prepare(
    "SELECT * FROM reading_progress WHERE user_id = ? AND book_id = ?",
  )
    .bind(user.id, bookId)
    .first<ProgressRow>();

  return c.json({ data: row ? mapProgress(row) : null }, 200);
});

readingProgressRoutes.patch("/:id/progress", async (c) => {
  const user = c.get("user");
  const bookId = c.req.param("id");
  await requireBookRow(c.env, bookId);

  const body = await readJson<z.infer<typeof progressPatchSchema>>(
    c,
    progressPatchSchema,
  );

  if (
    body.location === undefined &&
    body.page === undefined &&
    body.percentage === undefined
  ) {
    throw validationError([
      {
        field: "location",
        message: "At least one of location, page, or percentage is required.",
      },
    ]);
  }

  const existing = await c.env.DB.prepare(
    "SELECT * FROM reading_progress WHERE user_id = ? AND book_id = ?",
  )
    .bind(user.id, bookId)
    .first<ProgressRow>();

  // Last-write-wins by client timestamp. An equal timestamp is accepted so a
  // retried identical payload is idempotent.
  if (
    body.clientUpdatedAt !== undefined &&
    existing?.client_updated_at !== null &&
    existing?.client_updated_at !== undefined &&
    body.clientUpdatedAt < existing.client_updated_at
  ) {
    throw new ApiError(
      409,
      "PROGRESS_CONFLICT",
      "A newer progress update already exists.",
      { progress: mapProgress(existing) },
    );
  }

  const now = Date.now();
  const locationType = body.locationType ?? existing?.location_type ?? "page";
  const location =
    body.location !== undefined ? body.location : (existing?.location ?? null);
  const page = body.page !== undefined ? body.page : (existing?.page ?? null);
  const percentage =
    body.percentage !== undefined
      ? clampPercentage(body.percentage)
      : (existing?.percentage ?? 0);
  const device =
    body.device !== undefined ? body.device : (existing?.device ?? null);
  const clientUpdatedAt = body.clientUpdatedAt ?? now;

  await c.env.DB.prepare(
    `INSERT INTO reading_progress
       (user_id, book_id, location, location_type, page, percentage, device,
        client_updated_at, last_read_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, book_id) DO UPDATE SET
       location = excluded.location,
       location_type = excluded.location_type,
       page = excluded.page,
       percentage = excluded.percentage,
       device = excluded.device,
       client_updated_at = excluded.client_updated_at,
       last_read_at = excluded.last_read_at,
       updated_at = excluded.updated_at`,
  )
    .bind(
      user.id,
      bookId,
      location,
      locationType,
      page,
      percentage,
      device,
      clientUpdatedAt,
      now,
      now,
    )
    .run();

  const stored = await c.env.DB.prepare(
    "SELECT * FROM reading_progress WHERE user_id = ? AND book_id = ?",
  )
    .bind(user.id, bookId)
    .first<ProgressRow>();

  return c.json({ data: stored ? mapProgress(stored) : null }, 200);
});

/* ------------------------------------------------------------------------- */
/* Continue reading                                                          */
/* ------------------------------------------------------------------------- */

interface ContinueEntry {
  book: ReturnType<typeof mapBookSummary>;
  progress: ReturnType<typeof mapProgress>;
}

/**
 * Most recently read, unfinished books for a user.
 *
 * Shared by `GET /api/reading/continue` and the dashboard's "Continue Reading"
 * scroller so both stay in sync.
 */
export async function loadContinueReading(
  env: Env,
  userId: string,
  limit: number,
  includeCompleted = false,
): Promise<ContinueEntry[]> {
  const completionClause = includeCompleted ? "" : "AND p.percentage < 99.5";
  const progressRows = await env.DB.prepare(
    `SELECT p.*
       FROM reading_progress p
      WHERE p.user_id = ? ${completionClause}
      ORDER BY p.last_read_at DESC
      LIMIT ?`,
  )
    .bind(userId, limit)
    .all<ProgressRow>();

  const rows = progressRows.results;
  if (rows.length === 0) return [];

  const bookIds = rows.map((row) => row.book_id);
  const placeholders = bookIds.map(() => "?").join(",");
  const bookRows = await env.DB.prepare(
    `SELECT * FROM books WHERE id IN (${placeholders})`,
  )
    .bind(...bookIds)
    .all<BookRow>();

  const bookById = new Map(bookRows.results.map((row) => [row.id, row]));
  const tags = await loadTagsForBooks(env, bookIds);

  const data: ContinueEntry[] = [];
  for (const progress of rows) {
    const book = bookById.get(progress.book_id);
    if (!book) continue;
    data.push({
      book: mapBookSummary(book, tags.get(book.id) ?? [], false),
      progress: mapProgress(progress),
    });
  }
  return data;
}

export const readingContinueRoutes = new Hono<AppEnv>();

readingContinueRoutes.use("*", resolveSession, requireAuth);

readingContinueRoutes.get("/continue", async (c) => {
  const user = c.get("user");
  const query = readQuery<z.infer<typeof continueQuerySchema>>(
    c,
    continueQuerySchema,
  );

  const data = await loadContinueReading(
    c.env,
    user.id,
    query.limit ?? 10,
    isTruthy(query.includeCompleted),
  );
  return c.json({ data }, 200);
});

/* ------------------------------------------------------------------------- */
/* Reading sessions                                                          */
/* ------------------------------------------------------------------------- */

/** Sessions longer than this are clamped (guards against sleeping tabs). */
const MAX_SESSION_MS = 6 * 60 * 60 * 1000; // 6 hours
const MAX_SESSION_BATCH = 20;

const readingSessionSchema = z
  .object({
    bookId: z.string().uuid("bookId must be a valid UUID."),
    startedAt: z.number().int().nonnegative(),
    endedAt: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative(),
    pagesRead: z.number().int().min(0).nullable().optional(),
  })
  .strict();

const readingSessionsBodySchema = z
  .object({
    sessions: z
      .array(readingSessionSchema)
      .min(1, "At least one session is required.")
      .max(MAX_SESSION_BATCH, `At most ${MAX_SESSION_BATCH} sessions per batch.`),
  })
  .strict();

export const readingSessionRoutes = new Hono<AppEnv>();

readingSessionRoutes.use("*", resolveSession, requireAuth);

readingSessionRoutes.post("/sessions", async (c) => {
  const user = c.get("user");
  const body = await readJson<z.infer<typeof readingSessionsBodySchema>>(
    c,
    readingSessionsBodySchema,
  );

  // Reject inverted session windows before touching the database.
  const details: Array<{ field: string; message: string }> = [];
  body.sessions.forEach((session, index) => {
    if (session.endedAt <= session.startedAt) {
      details.push({
        field: `sessions.${index}.endedAt`,
        message: "endedAt must be greater than startedAt.",
      });
    }
  });
  if (details.length > 0) validationError(details);

  // Verify every referenced book exists in one round trip.
  const bookIds = [...new Set(body.sessions.map((session) => session.bookId))];
  const placeholders = bookIds.map(() => "?").join(",");
  const found = await c.env.DB.prepare(
    `SELECT id FROM books WHERE id IN (${placeholders})`,
  )
    .bind(...bookIds)
    .all<{ id: string }>();
  const known = new Set(found.results.map((row) => row.id));

  const missingDetails: Array<{ field: string; message: string }> = [];
  body.sessions.forEach((session, index) => {
    if (!known.has(session.bookId)) {
      missingDetails.push({
        field: `sessions.${index}.bookId`,
        message: "Book not found.",
      });
    }
  });
  if (missingDetails.length > 0) validationError(missingDetails);

  const statements = body.sessions.map((session) =>
    c.env.DB.prepare(
      `INSERT INTO reading_sessions
         (id, user_id, book_id, started_at, ended_at, duration_ms, pages_read)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      randomUuid(),
      user.id,
      session.bookId,
      session.startedAt,
      session.endedAt,
      Math.min(session.durationMs, MAX_SESSION_MS),
      session.pagesRead ?? null,
    ),
  );

  await c.env.DB.batch(statements);
  return c.json({ data: { inserted: statements.length } }, 201);
});
