/**
 * Expiring share links.
 *
 * Authenticated:
 *   POST   /api/books/:id/share
 *   GET    /api/books/:id/shares
 *   DELETE /api/shares/:id
 *   POST   /api/shares/:id/email
 *
 * Public (no session):
 *   GET /api/share/:token
 *   GET /api/share/:token/download   (atomic download-count increment)
 *   GET /api/share/:token/cover
 *   GET /s/:token                    (Open Graph landing page)
 *
 * The Worker never streams book bytes to a downloader: it mints a short-lived
 * presigned R2 URL. The cover endpoint does stream (small) image bytes.
 */

import { Hono } from "hono";
import { z } from "zod";
import type {
  AppContext,
  AppEnv,
  BookRow,
  ShareLinkDto,
  ShareLinkRow,
} from "../types";
import { parseBookAuthors, requireBookRow } from "../lib/books";
import { randomToken } from "../lib/crypto";
import { ApiError, validationError } from "../lib/errors";
import { presignR2 } from "../lib/presign";
import { created, iso } from "../lib/response";
import { loadAdminSettings } from "../lib/settings";
import {
  asciiFilename,
  emailSchema,
  optionalText,
  readJson,
  sanitizeFilename,
} from "../lib/validation";
import { requireAuth, resolveSession } from "../middleware/auth";

const MIN_EXPIRY_SECONDS = 3_600; // 1 hour
const MAX_EXPIRY_SECONDS = 90 * 86_400; // 90 days
const DOWNLOAD_TTL_SECONDS = 5 * 60;
const EMAIL_TIMEOUT_MS = 5_000;
const LIBRARY_NAME = "Cloud Library";

/* ------------------------------------------------------------------------- */
/* Schemas                                                                   */
/* ------------------------------------------------------------------------- */

const createShareSchema = z
  .object({
    expiresInSeconds: z
      .number()
      .int()
      .min(MIN_EXPIRY_SECONDS)
      .max(MAX_EXPIRY_SECONDS)
      .optional(),
    expiresAt: z
      .union([
        z.string().trim().min(1).max(64),
        z.number().int().positive(),
      ])
      .optional(),
    maxDownloads: z.number().int().min(1).max(1_000).nullable().optional(),
    recipientEmail: emailSchema.nullable().optional(),
    message: optionalText(2_000),
  })
  .strict();

const emailShareSchema = z
  .object({
    to: emailSchema,
    message: optionalText(2_000),
  })
  .strict();

/* ------------------------------------------------------------------------- */
/* Shared helpers                                                            */
/* ------------------------------------------------------------------------- */

function requestOrigin(c: AppContext): string {
  const configured = c.env.APP_ORIGIN?.split(/[,\s]+/)
    .map((value) => value.trim())
    .find(Boolean);
  if (configured) return configured.replace(/\/+$/, "");
  return new URL(c.req.url).origin;
}

interface ShareUrls {
  url: string;
  subject: string;
  text: string;
  whatsappUrl: string;
  mailtoUrl: string;
}

function buildShareUrlsForOrigin(
  origin: string,
  book: BookRow,
  token: string,
  recipient: string | null = null,
): ShareUrls {
  const base = origin.replace(/\/+$/, "");
  const url = `${base}/s/${token}`;
  const authors = parseBookAuthors(book.authors);
  const authorLine = authors.join(", ");
  const titleLine = authors[0] ? `${book.title} — ${authors[0]}` : book.title;

  const subject = `${book.title} — shared from ${LIBRARY_NAME}`;
  const text = `${authorLine ? `${authorLine} ` : ""}shared a book with you: ${url}`;
  const whatsappUrl = `https://wa.me/?text=${encodeURIComponent(`${titleLine} ${url}`)}`;
  const to = recipient ? encodeURIComponent(recipient) : "";
  const mailtoUrl = `mailto:${to}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;

  return { url, subject, text, whatsappUrl, mailtoUrl };
}

function mapShare(row: ShareLinkRow, book: BookRow, origin: string): ShareLinkDto {
  const urls = buildShareUrlsForOrigin(
    origin,
    book,
    row.token,
    row.recipient_email,
  );
  return {
    id: row.id,
    bookId: row.book_id,
    token: row.token,
    url: urls.url,
    expiresAt: iso(row.expires_at) as string,
    maxDownloads: row.max_downloads,
    downloadCount: row.download_count,
    revokedAt: iso(row.revoked_at),
    recipientEmail: row.recipient_email,
    createdAt: iso(row.created_at) as string,
    whatsappUrl: urls.whatsappUrl,
    mailtoUrl: urls.mailtoUrl,
  };
}

async function loadShareById(
  env: AppEnv["Bindings"],
  id: string,
): Promise<ShareLinkRow | null> {
  return env.DB.prepare("SELECT * FROM share_links WHERE id = ?")
    .bind(id)
    .first<ShareLinkRow>();
}

function assertShareActive(row: ShareLinkRow): void {
  if (row.revoked_at !== null || row.expires_at <= Date.now()) {
    throw new ApiError(
      410,
      "SHARE_UNAVAILABLE",
      "This share link is no longer available.",
    );
  }
}

function assertShareOwner(
  row: ShareLinkRow,
  userId: string,
  role: "admin" | "user",
): void {
  if (row.created_by !== userId && role !== "admin") {
    throw new ApiError(
      403,
      "FORBIDDEN",
      "Only the share creator or an admin can manage this link.",
    );
  }
}

function downloadFilename(book: BookRow): string {
  const authors = parseBookAuthors(book.authors);
  const base = authors.length > 0 ? `${book.title} - ${authors[0]}` : book.title;
  return `${sanitizeFilename(base, "book").slice(0, 175)}.${book.format}`;
}

function contentDisposition(filename: string): string {
  return `attachment; filename="${asciiFilename(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/* ------------------------------------------------------------------------- */
/* Authenticated: create and list                                            */
/* ------------------------------------------------------------------------- */

export const bookShareRoutes = new Hono<AppEnv>();
bookShareRoutes.use("*", resolveSession, requireAuth);

bookShareRoutes.post("/:id/share", async (c) => {
  const user = c.get("user");
  const book = await requireBookRow(c.env, c.req.param("id"));
  const body = await readJson<z.infer<typeof createShareSchema>>(
    c,
    createShareSchema,
  );

  const settings = await loadAdminSettings(c.env);
  const maxDays = Math.max(1, Math.floor(settings.sharing.maxExpiryDays));
  const maxSeconds = Math.max(
    MIN_EXPIRY_SECONDS,
    Math.min(MAX_EXPIRY_SECONDS, maxDays * 86_400),
  );
  const defaultDays = Math.max(1, Math.floor(settings.sharing.defaultExpiryDays));
  const defaultSeconds = Math.max(
    MIN_EXPIRY_SECONDS,
    Math.min(maxSeconds, defaultDays * 86_400),
  );

  const now = Date.now();
  let expiresAtMs: number;
  if (body.expiresAt !== undefined) {
    const parsed =
      typeof body.expiresAt === "number"
        ? body.expiresAt
        : Date.parse(body.expiresAt);
    if (!Number.isFinite(parsed)) {
      throw validationError([
        {
          field: "expiresAt",
          message: "Must be an ISO-8601 timestamp or epoch milliseconds.",
        },
      ]);
    }
    expiresAtMs = parsed;
  } else {
    expiresAtMs = now + (body.expiresInSeconds ?? defaultSeconds) * 1_000;
  }

  if (expiresAtMs < now + MIN_EXPIRY_SECONDS * 1_000) {
    throw validationError([
      { field: "expiresAt", message: "Expiry must be at least 1 hour from now." },
    ]);
  }
  if (expiresAtMs > now + maxSeconds * 1_000) {
    throw validationError([
      {
        field: "expiresAt",
        message: `Expiry must be within ${maxSeconds / 86_400} days.`,
      },
    ]);
  }

  const id = crypto.randomUUID();
  const token = randomToken(32);

  await c.env.DB.prepare(
    `INSERT INTO share_links
       (id, token, book_id, created_by, expires_at, max_downloads, download_count,
        recipient_email, message, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  )
    .bind(
      id,
      token,
      book.id,
      user.id,
      expiresAtMs,
      body.maxDownloads ?? null,
      body.recipientEmail ?? null,
      body.message ?? null,
      now,
    )
    .run();

  const row = await loadShareById(c.env, id);
  if (!row) {
    throw new ApiError(500, "INTERNAL_ERROR", "Failed to create share link.");
  }

  return created(
    c,
    mapShare(row, book, requestOrigin(c)),
  );
});

bookShareRoutes.get("/:id/shares", async (c) => {
  const user = c.get("user");
  const book = await requireBookRow(c.env, c.req.param("id"));

  const rows =
    user.role === "admin"
      ? await c.env.DB.prepare(
          "SELECT * FROM share_links WHERE book_id = ? ORDER BY created_at DESC",
        )
          .bind(book.id)
          .all<ShareLinkRow>()
      : await c.env.DB.prepare(
          "SELECT * FROM share_links WHERE book_id = ? AND created_by = ? ORDER BY created_at DESC",
        )
          .bind(book.id, user.id)
          .all<ShareLinkRow>();

  const origin = requestOrigin(c);
  return c.json(
    { data: rows.results.map((row) => mapShare(row, book, origin)) },
    200,
  );
});

/* ------------------------------------------------------------------------- */
/* Authenticated: revoke and email                                           */
/* ------------------------------------------------------------------------- */

export const shareActionRoutes = new Hono<AppEnv>();
shareActionRoutes.use("*", resolveSession, requireAuth);

shareActionRoutes.delete("/:id", async (c) => {
  const user = c.get("user");
  const row = await loadShareById(c.env, c.req.param("id"));
  if (!row) {
    throw new ApiError(404, "SHARE_NOT_FOUND", "Share link not found.");
  }
  assertShareOwner(row, user.id, user.role);

  if (row.revoked_at === null) {
    await c.env.DB.prepare("UPDATE share_links SET revoked_at = ? WHERE id = ?")
      .bind(Date.now(), row.id)
      .run();
  }

  return c.json({ data: { revoked: true } }, 200);
});

shareActionRoutes.post("/:id/email", async (c) => {
  const user = c.get("user");
  const row = await loadShareById(c.env, c.req.param("id"));
  if (!row) {
    throw new ApiError(404, "SHARE_NOT_FOUND", "Share link not found.");
  }
  assertShareOwner(row, user.id, user.role);
  assertShareActive(row);

  const body = await readJson<z.infer<typeof emailShareSchema>>(
    c,
    emailShareSchema,
  );
  const book = await requireBookRow(c.env, row.book_id);
  const origin = requestOrigin(c);
  const urls = buildShareUrlsForOrigin(origin, book, row.token);

  const text = body.message
    ? `${body.message}\n\n${urls.text}`
    : urls.text;

  const webhookUrl = c.env.EMAIL_WEBHOOK_URL?.trim();
  if (webhookUrl) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const secret = c.env.EMAIL_WEBHOOK_SECRET?.trim();
    if (secret) headers.Authorization = `Bearer ${secret}`;

    try {
      const response = await fetch(webhookUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          to: body.to,
          subject: urls.subject,
          text,
          shareUrl: urls.url,
          expiresAt: iso(row.expires_at),
          book: {
            id: book.id,
            title: book.title,
            authors: parseBookAuthors(book.authors),
          },
        }),
        signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new ApiError(
          502,
          "EMAIL_DELIVERY_FAILED",
          "The email relay rejected the request.",
        );
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(
        502,
        "EMAIL_DELIVERY_FAILED",
        "The email relay could not be reached.",
      );
    }

    return c.json({ data: { delivered: true, method: "webhook" } }, 200);
  }

  const mailtoUrl = `mailto:${encodeURIComponent(body.to)}?subject=${encodeURIComponent(
    urls.subject,
  )}&body=${encodeURIComponent(text)}`;
  return c.json(
    { data: { delivered: false, method: "mailto", mailtoUrl } },
    200,
  );
});

/* ------------------------------------------------------------------------- */
/* Public JSON endpoints                                                     */
/* ------------------------------------------------------------------------- */

interface SharePublicRow extends ShareLinkRow {
  book_title: string;
  book_subtitle: string | null;
  book_authors: string;
  book_description: string | null;
  book_format: string;
  book_file_size: number;
  book_content_type: string;
  file_r2_key: string;
  cover_r2_key: string | null;
  cover_content_type: string | null;
  book_updated_at: number;
}

const SHARE_PUBLIC_SELECT = `
  SELECT s.*,
         b.title            AS book_title,
         b.subtitle         AS book_subtitle,
         b.authors          AS book_authors,
         b.description      AS book_description,
         b.format           AS book_format,
         b.file_size        AS book_file_size,
         b.content_type     AS book_content_type,
         b.file_r2_key      AS file_r2_key,
         b.cover_r2_key     AS cover_r2_key,
         b.cover_content_type AS cover_content_type,
         b.updated_at       AS book_updated_at
    FROM share_links s
    JOIN books b ON b.id = s.book_id
   WHERE s.token = ?`;

async function loadShareWithBook(
  env: AppEnv["Bindings"],
  token: string,
): Promise<SharePublicRow | null> {
  return env.DB.prepare(SHARE_PUBLIC_SELECT)
    .bind(token)
    .first<SharePublicRow>();
}

export const publicShareRoutes = new Hono<AppEnv>();

publicShareRoutes.get("/:token", async (c) => {
  const token = c.req.param("token");
  const row = await loadShareWithBook(c.env, token);
  if (!row) {
    throw new ApiError(404, "SHARE_NOT_FOUND", "Share link not found.");
  }
  assertShareActive(row);

  const authors = parseBookAuthors(row.book_authors);
  const downloadsRemaining =
    row.max_downloads === null
      ? null
      : Math.max(0, row.max_downloads - row.download_count);
  const encodedToken = encodeURIComponent(token);

  return c.json(
    {
      data: {
        book: {
          id: row.book_id,
          title: row.book_title,
          subtitle: row.book_subtitle,
          authors,
          description: row.book_description,
          format: row.book_format,
          fileSize: row.book_file_size,
          coverUrl: `/api/share/${encodedToken}/cover`,
        },
        share: {
          expiresAt: iso(row.expires_at) as string,
          maxDownloads: row.max_downloads,
          downloadCount: row.download_count,
          downloadsRemaining,
        },
        downloadUrl: `/api/share/${encodedToken}/download`,
      },
    },
    200,
  );
});

publicShareRoutes.get("/:token/download", async (c) => {
  const token = c.req.param("token");
  const now = Date.now();

  const row = await c.env.DB.prepare(
    `UPDATE share_links
        SET download_count = download_count + 1,
            last_accessed_at = ?
      WHERE token = ?
        AND revoked_at IS NULL
        AND expires_at > ?
        AND (max_downloads IS NULL OR download_count < max_downloads)
      RETURNING *`,
  )
    .bind(now, token, now)
    .first<ShareLinkRow>();

  if (!row) {
    throw new ApiError(
      410,
      "SHARE_UNAVAILABLE",
      "This share link is no longer available.",
    );
  }

  const book = await requireBookRow(c.env, row.book_id);
  const filename = downloadFilename(book);
  const url = await presignR2(c.env, {
    method: "GET",
    key: book.file_r2_key,
    expiresIn: DOWNLOAD_TTL_SECONDS,
    responseContentType: book.content_type,
    responseContentDisposition: contentDisposition(filename),
  });

  return c.json(
    {
      data: {
        url,
        expiresAt: iso(now + DOWNLOAD_TTL_SECONDS * 1_000) as string,
        filename,
        contentType: book.content_type,
        size: book.file_size,
      },
    },
    200,
  );
});

publicShareRoutes.get("/:token/cover", async (c) => {
  const token = c.req.param("token");
  const row = await loadShareWithBook(c.env, token);
  if (!row) {
    throw new ApiError(404, "SHARE_NOT_FOUND", "Share link not found.");
  }
  assertShareActive(row);

  if (!row.cover_r2_key) {
    throw new ApiError(404, "COVER_NOT_FOUND", "This book has no cover.");
  }

  const etag = `"${row.book_id}-${row.book_updated_at}"`;
  const headers = new Headers({
    "Content-Type": row.cover_content_type ?? "application/octet-stream",
    "Cache-Control": "public, max-age=3600",
    ETag: etag,
  });

  const ifNoneMatch = c.req.header("if-none-match");
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, { status: 304, headers });
  }

  const object = await c.env.BUCKET.get(row.cover_r2_key);
  if (!object) {
    throw new ApiError(404, "COVER_NOT_FOUND", "This book has no cover.");
  }

  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { status: 200, headers });
});

/* ------------------------------------------------------------------------- */
/* Public HTML landing page                                                  */
/* ------------------------------------------------------------------------- */

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

function unavailablePage(message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>Link unavailable — ${LIBRARY_NAME}</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
         background: #14151a; color: #e8e6e1; display: grid; place-items: center;
         min-height: 100vh; }
  main { max-width: 32rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.4rem; margin: 0 0 0.75rem; }
  p { color: #a8a6a1; line-height: 1.5; margin: 0; }
</style>
</head>
<body>
<main>
  <h1>Link unavailable</h1>
  <p>${escapeHtml(message)}</p>
</main>
</body>
</html>`;
}

function sharePage(
  token: string,
  row: SharePublicRow,
  origin: string,
): string {
  const authors = parseBookAuthors(row.book_authors);
  const title = row.book_title;
  const description = row.book_description ?? "";
  const encodedToken = encodeURIComponent(token);
  const coverUrl = `${origin}/api/share/${encodedToken}/cover`;
  const downloadApi = `${origin}/api/share/${encodedToken}/download`;
  const readerUrl = `${origin}/reader?book=${encodeURIComponent(row.book_id)}`;
  const hasCover = Boolean(row.cover_r2_key);

  const snippet = description.slice(0, 600);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)} — ${LIBRARY_NAME}</title>
<meta property="og:type" content="book">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(snippet || `${authors.join(", ")}`)}">
${hasCover ? `<meta property="og:image" content="${escapeHtml(coverUrl)}">` : ""}
<meta name="twitter:card" content="${hasCover ? "summary_large_image" : "summary"}">
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
         background: #14151a; color: #e8e6e1; }
  main { max-width: 44rem; margin: 0 auto; padding: 2.5rem 1.25rem 4rem; }
  .hero { display: flex; gap: 1.5rem; align-items: flex-start; flex-wrap: wrap; }
  .cover { width: 160px; border-radius: 8px; box-shadow: 0 12px 30px rgba(0,0,0,.45);
           background: #23252d; object-fit: cover; }
  h1 { font-size: 1.8rem; margin: 0 0 0.35rem; line-height: 1.2; }
  .subtitle { color: #b9b6b0; margin: 0 0 0.5rem; }
  .authors { color: #6c5ce7; font-weight: 600; margin: 0 0 1rem; }
  .desc { color: #b9b6b0; line-height: 1.6; white-space: pre-line; }
  .actions { display: flex; gap: 0.75rem; align-items: center; margin-top: 1.5rem; flex-wrap: wrap; }
  button, a.button { appearance: none; border: 0; border-radius: 8px; padding: 0.8rem 1.4rem;
         font-size: 1rem; font-weight: 600; cursor: pointer; text-decoration: none;
         background: #6c5ce7; color: #fff; }
  a.button { background: transparent; color: #b9b6b0; border: 1px solid #3a3d47; }
  button:disabled { opacity: 0.6; cursor: wait; }
  .status { color: #a8a6a1; min-height: 1.25rem; margin-top: 0.75rem; font-size: 0.9rem; }
</style>
</head>
<body>
<main>
  <div class="hero">
    ${hasCover ? `<img class="cover" src="${escapeHtml(coverUrl)}" alt="">` : ""}
    <div>
      <h1>${escapeHtml(title)}</h1>
      ${row.book_subtitle ? `<p class="subtitle">${escapeHtml(row.book_subtitle)}</p>` : ""}
      ${authors.length ? `<p class="authors">${escapeHtml(authors.join(", "))}</p>` : ""}
    </div>
  </div>
  ${snippet ? `<p class="desc">${escapeHtml(snippet)}</p>` : ""}
  <div class="actions">
    <button id="download" type="button">Download ${escapeHtml(row.book_format.toUpperCase())}</button>
    <a class="button" href="${escapeHtml(readerUrl)}">Open in reader</a>
  </div>
  <p id="status" class="status" role="status"></p>
</main>
<script>
(function () {
  var button = document.getElementById('download');
  var status = document.getElementById('status');
  if (!button) return;
  button.addEventListener('click', function () {
    button.disabled = true;
    status.textContent = 'Preparing download…';
    fetch(${JSON.stringify(downloadApi)})
      .then(function (response) {
        if (!response.ok) throw new Error('unavailable');
        return response.json();
      })
      .then(function (payload) {
        window.location.href = payload.data.url;
        status.textContent = '';
      })
      .catch(function () {
        status.textContent = 'This link is no longer available.';
        button.disabled = false;
      });
  });
})();
</script>
</body>
</html>`;
}

export const sharePageRoutes = new Hono<AppEnv>();

sharePageRoutes.get("/:token", async (c) => {
  const token = c.req.param("token");
  const origin = requestOrigin(c);
  const row = await loadShareWithBook(c.env, token);

  const html = (() => {
    if (!row) return unavailablePage("This link does not exist or has been removed.");
    if (row.revoked_at !== null || row.expires_at <= Date.now()) {
      return unavailablePage("This link has expired or was revoked.");
    }
    return sharePage(token, row, origin);
  })();

  const status = row && row.revoked_at === null && row.expires_at > Date.now() ? 200 : 410;

  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
});
