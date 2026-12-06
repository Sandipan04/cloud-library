/** Direct-to-R2 upload presigning and intent cancellation. */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, UploadIntentRow } from "../types";
import { randomUuid } from "../lib/crypto";
import { maxBookBytes, maxCoverBytes } from "../lib/env";
import { ApiError } from "../lib/errors";
import { presignR2 } from "../lib/presign";
import { iso } from "../lib/response";
import {
  authorPhotoObjectKey,
  bookFormatFromFilename,
  bookObjectKey,
  coverExtension,
  coverObjectKey,
  isAllowedBookContentType,
  normalizeContentType,
} from "../lib/storage";
import { readJson } from "../lib/validation";
import { requireAuth, resolveSession } from "../middleware/auth";

const UPLOAD_INTENT_TTL_MS = 60 * 60 * 1000; // 60 minutes
const PRESIGN_TTL_SECONDS = 15 * 60; // 15 minutes

const presignSchema = z
  .object({
    kind: z.enum(["book", "cover", "author-photo"]),
    bookId: z.string().uuid("bookId must be a valid UUID.").optional(),
    filename: z.string().trim().min(1).max(255),
    contentType: z.string().trim().min(1).max(200),
    size: z.number().int().positive(),
    sha256: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{64}$/, "sha256 must be 64 hex characters.")
      .transform((value) => value.toLowerCase())
      .optional(),
  })
  .strict();

export const uploadRoutes = new Hono<AppEnv>();

uploadRoutes.use("*", resolveSession, requireAuth);

uploadRoutes.post("/presign", async (c) => {
  const user = c.get("user");
  const body = await readJson<z.infer<typeof presignSchema>>(c, presignSchema);
  const contentType = normalizeContentType(body.contentType);
  const now = Date.now();

  let bookId: string;
  let key: string;

  if (body.kind === "book") {
    const format = bookFormatFromFilename(body.filename);
    if (!format || !isAllowedBookContentType(format, contentType)) {
      throw new ApiError(
        415,
        "UNSUPPORTED_FORMAT",
        "Book files must be EPUB, PDF, or CBZ with a matching content type.",
      );
    }
    if (body.size > maxBookBytes(c.env)) {
      throw new ApiError(413, "FILE_TOO_LARGE", "Book file exceeds the maximum size.");
    }

    if (body.bookId) {
      const pending = await c.env.DB.prepare(
        `SELECT 1 AS ok FROM upload_intents
          WHERE book_id = ? AND user_id = ? AND kind = 'book'
            AND status = 'pending' AND expires_at > ?`,
      )
        .bind(body.bookId, user.id, now)
        .first();
      if (!pending) {
        throw new ApiError(
          409,
          "UPLOAD_CONFLICT",
          "That bookId cannot be reused. Start a new upload instead.",
        );
      }
      bookId = body.bookId;
    } else {
      bookId = randomUuid();
    }
    key = bookObjectKey(bookId, format);
  } else if (body.kind === "cover") {
    if (!body.bookId) {
      throw new ApiError(422, "VALIDATION_ERROR", "One or more fields are invalid.", [
        { field: "bookId", message: "bookId is required for cover uploads." },
      ]);
    }
    const extension = coverExtension(contentType);
    if (!extension) {
      throw new ApiError(
        415,
        "UNSUPPORTED_FORMAT",
        "Covers must be JPEG, PNG, or WebP images.",
      );
    }
    if (body.size > maxCoverBytes(c.env)) {
      throw new ApiError(413, "FILE_TOO_LARGE", "Cover image exceeds the maximum size.");
    }

    const book = await c.env.DB.prepare(
      "SELECT uploaded_by FROM books WHERE id = ?",
    )
      .bind(body.bookId)
      .first<{ uploaded_by: string | null }>();

    if (book) {
      if (book.uploaded_by !== user.id && user.role !== "admin") {
        throw new ApiError(
          403,
          "FORBIDDEN",
          "Only the uploader or an admin can upload a cover for this book.",
        );
      }
    } else {
      const pendingBook = await c.env.DB.prepare(
        `SELECT 1 AS ok FROM upload_intents
          WHERE book_id = ? AND user_id = ? AND kind = 'book'
            AND status = 'pending' AND expires_at > ?`,
      )
        .bind(body.bookId, user.id, now)
        .first();
      if (!pendingBook) {
        throw new ApiError(404, "BOOK_NOT_FOUND", "Book not found.");
      }
    }

    bookId = body.bookId;
    key = coverObjectKey(bookId, extension);
  } else {
    // Author portraits are not tied to a book. No upload_intent row is created
    // (the intents table only allows 'book'/'cover'); instead the opaque
    // `uploadId` returned here is the server-generated R2 key, which the PATCH
    // /api/authors/:id endpoint validates and HEADs before persisting.
    const extension = coverExtension(contentType);
    if (!extension) {
      throw new ApiError(
        415,
        "UNSUPPORTED_FORMAT",
        "Author photos must be JPEG, PNG, or WebP images.",
      );
    }
    if (body.size > maxCoverBytes(c.env)) {
      throw new ApiError(413, "FILE_TOO_LARGE", "Author photo exceeds the maximum size.");
    }

    const photoKey = authorPhotoObjectKey(randomUuid(), extension);
    const uploadUrl = await presignR2(c.env, {
      method: "PUT",
      key: photoKey,
      expiresIn: PRESIGN_TTL_SECONDS,
      contentType,
    });

    return c.json(
      {
        data: {
          uploadId: photoKey,
          kind: body.kind,
          key: photoKey,
          uploadUrl,
          method: "PUT",
          headers: { "Content-Type": contentType },
          expiresAt: iso(now + PRESIGN_TTL_SECONDS * 1000),
        },
      },
      201,
    );
  }

  // The same server-derived key can be re-presigned by the same user; free the
  // old intent (and any partial object) so the UNIQUE constraint does not fire.
  const existing = await c.env.DB.prepare(
    "SELECT * FROM upload_intents WHERE r2_key = ?",
  )
    .bind(key)
    .first<UploadIntentRow>();

  if (existing) {
    if (existing.user_id !== user.id) {
      throw new ApiError(409, "UPLOAD_CONFLICT", "That object key is already in use.");
    }
    await c.env.DB.prepare("DELETE FROM upload_intents WHERE id = ?")
      .bind(existing.id)
      .run();
    if (existing.status === "pending") {
      try {
        await c.env.BUCKET.delete(key);
      } catch {
        // Best-effort cleanup; the presign proceeds regardless.
      }
    }
  }

  const uploadId = randomUuid();
  const expiresAt = now + UPLOAD_INTENT_TTL_MS;

  await c.env.DB.prepare(
    `INSERT INTO upload_intents
       (id, user_id, book_id, kind, r2_key, content_type, expected_size,
        expected_sha256, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  )
    .bind(
      uploadId,
      user.id,
      bookId,
      body.kind,
      key,
      contentType,
      body.size,
      body.sha256 ?? null,
      now,
      expiresAt,
    )
    .run();

  const uploadUrl = await presignR2(c.env, {
    method: "PUT",
    key,
    expiresIn: PRESIGN_TTL_SECONDS,
    contentType,
  });

  return c.json(
    {
      data: {
        uploadId,
        bookId,
        kind: body.kind,
        key,
        uploadUrl,
        method: "PUT",
        headers: { "Content-Type": contentType },
        expiresAt: iso(now + PRESIGN_TTL_SECONDS * 1000),
      },
    },
    201,
  );
});

uploadRoutes.delete("/:uploadId", async (c) => {
  const user = c.get("user");
  const uploadId = c.req.param("uploadId");

  const intent = await c.env.DB.prepare(
    "SELECT * FROM upload_intents WHERE id = ?",
  )
    .bind(uploadId)
    .first<UploadIntentRow>();

  if (!intent || intent.user_id !== user.id) {
    throw new ApiError(404, "UPLOAD_NOT_FOUND", "Upload not found.");
  }
  if (intent.status === "committed") {
    throw new ApiError(409, "UPLOAD_COMMITTED", "This upload has already been committed.");
  }

  if (intent.status === "pending") {
    await c.env.DB.prepare(
      "UPDATE upload_intents SET status = 'aborted' WHERE id = ?",
    )
      .bind(intent.id)
      .run();
    try {
      await c.env.BUCKET.delete(intent.r2_key);
    } catch {
      // Best-effort object cleanup.
    }
  }

  return c.json({ data: { aborted: true } }, 200);
});
