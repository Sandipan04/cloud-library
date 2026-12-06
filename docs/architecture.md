# Architecture

A technical deep dive into how Cloud Library is put together: the request flow, database schema, authentication and CSRF, the upload/download pipeline, and the frontend internals.

- **[Deployment](./deployment.md)** — how to stand it up.
- **[API Reference](./api-reference.md)** — the HTTP surface.
- **[Metadata Providers](./metadata-providers.md)** — the enrichment layer.

## Contents

- [System overview](#system-overview)
- [Request flow](#request-flow)
- [Runtime: env & bindings](#runtime-env--bindings)
- [Database schema reference](#database-schema-reference)
- [Authentication, sessions & CSRF](#authentication-sessions--csrf)
- [Upload & download pipeline](#upload--download-pipeline)
- [R2 object layout](#r2-object-layout)
- [Frontend architecture](#frontend-architecture)
- [Dispatch order & route mounting](#dispatch-order--route-mounting)

---

## System overview

```mermaid
flowchart TD
    Browser["Browser\nvanilla HTML / CSS / ES modules"]
    Pages["Cloudflare Pages\nfrontend/ (static, no build)"]
    Fn["Pages Function\nfunctions/api/*"]
    Worker["Worker API\nHono + TypeScript\nworker/src/index.ts"]
    D1[("Cloudflare D1\nSQLite · binding DB")]
    R2[("Cloudflare R2\nprivate bucket · binding BUCKET")]
    Providers["7 metadata providers\n(parallel fetch)"]

    Browser -->|"GET / · /reader.html"| Pages
    Browser -->|"/api/* (same origin)"| Fn
    Fn -->|"API service binding"| Worker
    Worker -->|"SQL"| D1
    Worker -->|"presign (aws4fetch) + small reads"| R2
    Browser -->|"presigned PUT / GET\n(bytes never touch the Worker)"| R2
    Worker -->|"Promise.allSettled"| Providers
```

| Layer | Tech | Responsibility |
|---|---|---|
| **Frontend** | Vanilla HTML/CSS/ES modules | UI, hash router, client-side metadata extraction, reader, client-side zipping. |
| **Edge proxy** | Cloudflare Pages Functions | Forwards `/api/*` to the Worker via the `API` binding (same-origin). |
| **API** | Cloudflare Worker (Hono + zod) | Auth, validation, SQL, presigning, provider aggregation, shares. |
| **Relational store** | Cloudflare D1 (SQLite) | Users, books, libraries, shelves, tags, progress, annotations, shares, caches. |
| **Object store** | Cloudflare R2 (private) | Book files, covers, author photos. |
| **Enrichment** | 7 external metadata APIs | Metadata and covers. |

---

## Request flow

1. The browser loads the static app from **Pages** (`index.html`, `reader.html`, `css/`, `js/`).
2. All API calls go to `/api/*` **same-origin**.
3. `frontend/functions/api/[[path]].js` forwards the request through the **`API` service binding**:

   ```js
   export function onRequest(context) {
     return context.env.API.fetch(context.request);
   }
   ```

   Because the browser and API share an origin, the session cookie (`cl_session`) is sent automatically — **no CORS is needed in production**.
4. The Worker (`worker/src/index.ts`) routes the request, runs `securityMiddleware` (headers, JSON size cap, CSRF/CORS), resolves the session, validates the body with zod, and executes SQL against **D1**.
5. For file bytes, the Worker **signs** R2 URLs (via `aws4fetch`) and returns them; the browser transfers directly to/from **R2**. Small objects (covers, author photos) are streamed by the Worker through the `BUCKET` binding.
6. Errors are normalized into the `{ error: { code, message, details? } }` envelope by `app.onError`; unknown routes return `404 NOT_FOUND`.

---

## Runtime: env & bindings

Bindings come from `worker/wrangler.toml`:

| Binding | Type | Purpose |
|---|---|---|
| `DB` | D1 | Queries/migrations. |
| `BUCKET` | R2 | Direct reads/`HEAD`/`delete` of objects. |
| `API` | Service binding (Pages) | Lets the Pages Function reach the Worker. |

Environment variables (see [Deployment → Environment variables](./deployment.md#environment-variables)) are read via `lib/env.ts` with safe defaults and clamping:

- `sessionTtlDays` (default 30, min 1), `pbkdf2Iterations` (default **and cap** 100,000).
- `maxBookBytes` (512 MiB), `maxCoverBytes` (10 MiB), `maxBulkBytes` (5 GiB).
- `r2BucketName` → `R2_BUCKET_NAME` → `R2_BUCKET` → `cloud-library`.

D1 stores **timestamps as epoch milliseconds** (INTEGER); the API converts them to ISO-8601 UTC with `iso()`. Booleans are `0/1`. JSON columns are validated with SQLite `json_valid()`.

---

## Database schema reference

Migrations live in `worker/migrations/` and are applied in order. All foreign keys are declared and **enforced by D1**.

### `0001_init.sql` — core

**`users`** — accounts (no public registration).

| Column | Notes |
|---|---|
| `id` | TEXT PK (UUID). |
| `email` | `COLLATE NOCASE UNIQUE`, NOT NULL. |
| `password_hash`, `password_salt` | PBKDF2-SHA256. |
| `password_iterations` | `CHECK >= 100000`. |
| `password_algorithm` | default `PBKDF2-SHA256`. |
| `display_name` | `CHECK trim() <> ''`. |
| `role` | `CHECK IN ('admin','user')`, default `user`. |
| `is_active` | `0/1`, default 1. |
| `must_change_password` | `0/1`, default 0. |
| `created_at`, `updated_at` | epoch ms. |
| `last_login_at` | nullable. |

Indexes: `idx_users_role_active (role,is_active)`, `idx_users_active (is_active)`, `idx_users_created_at`.

**`sessions`** — D1-backed cookie sessions.

| Column | Notes |
|---|---|
| `id` | TEXT PK, `CHECK length=64` — the **SHA-256 of the raw cookie token**, never the token itself. |
| `user_id` | FK → `users` `ON DELETE CASCADE`. |
| `created_at`, `last_seen_at`, `expires_at`, `revoked_at` | epoch ms; `CHECK expires_at > created_at`. |
| `user_agent`, `ip_hash` | optional metadata. |

Indexes: `idx_sessions_user_id (user_id,created_at DESC)`, `idx_sessions_expires_at`.

**`books`** — the catalogue.

| Column | Notes |
|---|---|
| `id` | TEXT PK (UUID). |
| `title` | `CHECK trim() <> ''`. |
| `subtitle`, `sort_title`, `isbn`, `publisher`, `description`, `published_date`, `language`, `series`, `series_index` | nullable metadata. `isbn` normalized (13 digits preferred). |
| `authors` | JSON array, `CHECK json_valid AND json_type='array'`, default `[]`. |
| `page_count` | `CHECK >= 0`. |
| `cover_r2_key`, `cover_content_type`, `cover_size` | UNIQUE key; `cover_size > 0`. |
| `file_r2_key` | NOT NULL UNIQUE. |
| `original_filename` | NOT NULL. |
| `format` | `CHECK IN ('epub','pdf','cbz')`. |
| `content_type` | NOT NULL. |
| `file_size` | `CHECK > 0`. |
| `file_hash` | `CHECK length=64` (SHA-256 hex) or NULL. |
| `uploaded_by` | FK → `users` `ON DELETE SET NULL`. |
| `source_provider` | `CHECK IN ('google_books','open_library','hardcover','manual')`. |
| `source_id` | nullable. |
| `metadata` | JSON object, default `{}`. |
| `created_at`, `updated_at` | epoch ms. |

Indexes: `idx_books_created_at`, `idx_books_title`, `idx_books_sort_title`, `idx_books_format`, `idx_books_isbn`, `idx_books_uploaded_by`, `idx_books_series`, and a **partial UNIQUE** `uq_books_file_hash (file_hash) WHERE file_hash IS NOT NULL` for dedup.

**`shelves`** (per-user): `id`, `user_id` FK CASCADE, `name`, `description`, `position`, timestamps. `UNIQUE (user_id, name COLLATE NOCASE)`.
**`book_shelves`**: `PRIMARY KEY (book_id, shelf_id)`, `position`, `added_at`; FKs CASCADE.
**`tags`** (shared): `id`, `name UNIQUE COLLATE NOCASE`, `color`, `created_by`, `created_at`.
**`book_tags`**: `PRIMARY KEY (book_id, tag_id)`; FKs CASCADE.

**`reading_progress`** — per-user, per-book.

| Column | Notes |
|---|---|
| `user_id`, `book_id` | **PRIMARY KEY (user_id, book_id)**; both FK CASCADE. |
| `location` | EPUB CFI or page locator. |
| `location_type` | `CHECK IN ('page','cfi')`, default `page`. |
| `page` | `CHECK >= 0` or NULL. |
| `percentage` | REAL, `CHECK 0..100`, default 0. |
| `device` | nullable. |
| `client_updated_at` | client clock — **last-write-wins**. |
| `last_read_at`, `updated_at` | epoch ms. |

Indexes: `idx_progress_user_last_read (user_id,last_read_at DESC)`, `idx_progress_book`.

**`bookmarks`** — `id`, `user_id`/`book_id` CASCADE, `location`, `location_type CHECK page|cfi`, `page`, `label`, `note`, `color`, `created_at`, `updated_at`. **UNIQUE `(user_id, book_id, location_type, location)`**.

**`annotations`** — `id`, `user_id`/`book_id` CASCADE, `kind CHECK IN ('highlight','note')`, `location`, `end_location`, `location_type CHECK page|cfi`, `page`, `selected_text`, `note`, `color`, timestamps.

**`user_preferences`** — `user_id` PK, `reader_settings` JSON object, `ui_settings` JSON object, `updated_at`.
**`app_settings`** — `key` PK (`length 1..100`), `value` JSON (`json_valid`), `updated_by`, `updated_at`. Seeded defaults: `library.name`="Cloud Library", `metadata.providers`={google_books,open_library,hardcover:true}, `sharing.default_expiry_days`=7, `sharing.max_expiry_days`=90, `email.relay`={enabled:false,from_name:"Cloud Library"}, `uploads.bulk_max_files`=50.

**`share_links`** — `id`, `token UNIQUE CHECK length 32..128`, `book_id` FK CASCADE, `created_by`, `expires_at`, `max_downloads` (null or >0), `download_count` (≥0), `last_accessed_at`, `revoked_at`, `recipient_email`, `message`, `created_at`. Two table-level CHECKs: `expires_at > created_at` and `download_count <= max_downloads`. Indexes on `(book_id, created_at DESC)`, `(created_by, created_at DESC)`, `expires_at`.

**`upload_intents`** — presigned-upload bookkeeping.

| Column | Notes |
|---|---|
| `id` | TEXT PK. |
| `user_id` | FK CASCADE. |
| `book_id` | nullable-by-design (the target id). |
| `kind` | `CHECK IN ('book','cover')` — **author photos do not use this table** (no intent row). |
| `r2_key` | NOT NULL UNIQUE. |
| `content_type`, `expected_size (>0)`, `expected_sha256 (len 64 or null)` | verification. |
| `status` | `CHECK IN ('pending','committed','aborted')`. |
| `created_at`, `expires_at`, `committed_at` | `CHECK expires_at > created_at`. |

Indexes: `(user_id,status,created_at DESC)`, `(book_id,kind)`, `(status,expires_at)`.

**`metadata_cache`** — `cache_key` PK, `provider CHECK IN ('google_books','open_library','hardcover','merged')`, `payload` JSON, `expires_at`, `created_at`. *(Only these four provider values are cacheable — the keyless providers aren't stored here.)*

**`auth_attempts`** — `id` autoincrement, `scope CHECK IN ('login','bootstrap','admin','settings','share','metadata','upload')`, `bucket_key`, `success 0/1`, `ip_hash`, `created_at`.
**`rate_limits`** — `PRIMARY KEY (bucket_key, window_start)`, `count`.
**`idempotency_keys`** — `PRIMARY KEY (user_id, idempotency_key)`, `method`, `path`, `request_hash`, `response_status`, `response_body`, timestamps.

### `0002_libraries.sql`

**`libraries`** — `id` PK, `parent_id` **self-FK `ON DELETE CASCADE`**, `name` (`trim>0`), `description`, `icon`, `position`, `created_by` FK SET NULL, timestamps.
- **UNIQUE** expression index `uq_libraries_parent_name (IFNULL(parent_id,''), name COLLATE NOCASE)`.
- Indexes: `(parent_id, position, created_at)`, `(position, created_at)`.
- Seeds the default library `00000000-0000-0000-0000-000000000001` / **“Library”** / icon `library`.
- Adds `books.library_id` FK `ON DELETE SET NULL` and backfills existing books to the default library; index `idx_books_library (library_id, created_at DESC)`.

### `0003_metadata_center.sql`

- `books.locked_fields` TEXT default `'[]'` (JSON field-lock list).
- `libraries.provider_priority` TEXT (JSON array; NULL = inherit global).
- Seeds `app_settings['metadata.provider_priority'] = ["google_books","open_library","hardcover"]`.
- Index `idx_books_source (source_provider, source_id)`.

### `0004_dashboard_stats.sql`

**`reading_sessions`** — `id` PK, `user_id`/`book_id` FK CASCADE, `started_at`, `ended_at`, `duration_ms CHECK >= 0`, `pages_read`, `created_at`. Indexes `(user_id,started_at DESC)`, `(book_id,started_at DESC)`. *(Dashboard layout lives in `user_preferences.ui_settings`, not a table.)*

### `0005_authors.sql`

**`authors`** — `id` PK, `name` (`trim>0`), `name_key` **UNIQUE**, `sort_name`, `bio`, `photo_r2_key`, `links_json` JSON default `{}`, timestamps. Index `idx_authors_sort (sort_name, name)`.

### `0006_notebook_magic_shelves.sql`

**`magic_shelves`** — `id` PK, `user_id` FK CASCADE, `name`, `icon`, `filter_json` default `{"match":"all","rules":[]}` (JSON-valid), `position`, timestamps. **UNIQUE `(user_id, name COLLATE NOCASE)`**; index `(user_id, position, created_at)`.

### `0007_metadata_manager_duplicates.sql`

- Non-unique `idx_books_file_hash (file_hash) WHERE file_hash IS NOT NULL` (lookup for the duplicate scanner; the UNIQUE constraint remains).
- **`duplicate_dismissals`** — `id` PK, `user_id` FK CASCADE, `group_key`, `created_at`. **UNIQUE `(user_id, group_key)`**.

### `updated_at` triggers

`AFTER UPDATE … WHEN NEW.updated_at = OLD.updated_at` triggers auto-touch `updated_at` on: `users`, `books`, `shelves`, `bookmarks`, `annotations`, `reading_progress`, `user_preferences`, `app_settings` (and `libraries`).

---

## Authentication, sessions & CSRF

### Passwords & sessions

- **PBKDF2-SHA256**, iterations from `PBKDF2_ITERATIONS` clamped to **100,000** (Cloudflare's cap). Passwords are **12–256 bytes**.
- Login issues a random token stored in an **HttpOnly, SameSite=Lax** cookie named **`cl_session`** (also `Secure` on HTTPS).
- Only the **SHA-256 of the token** is stored in `sessions.id`. TTL defaults to **30 days**.
- Middleware tiers:
  - `resolveSession` — loads the user from the cookie (no rejection).
  - `requireSession` — used by `/setup`, login, `/me`, and settings **GET**, so a user who must change their password can still reach them.
  - `requireAuth` — used everywhere else; **blocks** with `403 PASSWORD_CHANGE_REQUIRED` when `must_change_password` is set, and `401` when there's no valid session.
  - `requireAdmin` — requires `role='admin'`.
- Password change (via `POST /api/settings/password`) revokes all other sessions and rotates the current one. Admin password changes and account disables also revoke sessions.

### CSRF & `APP_ORIGIN`

`middleware/security.ts` provides defense-in-depth:

- **Unsafe methods** (`POST`, `PUT`, `PATCH`, `DELETE`) must carry an `Origin` (or a `Referer` whose origin matches) that is in the `APP_ORIGIN` allowlist. A `sec-fetch-site: cross-site` request is rejected with `403 FORBIDDEN`.
- **If `APP_ORIGIN` is unset**, the CSRF check is skipped — convenient for local dev, but you **must** set it in production.
- **JSON body cap** of **1 MiB** → `413 PAYLOAD_TOO_LARGE`.
- **Security headers** on every response: `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, an `X-Request-Id`, and HSTS over HTTPS.
- **CORS**: the Origin is echoed only if it's in the allowlist; credentials allowed; `Vary: Origin`. `OPTIONS` preflight returns `204` and allows `Content-Type, Idempotency-Key` (max-age 3600).
- **Cache-Control `no-store`** on sensitive routes: `/api/auth`, `/api/admin`, `/api/settings`, `*/download`, `*/download-manifest`, `/api/uploads/presign`.

### No public registration

`/api/auth/register` intentionally does not exist (falls through to `404 NOT_FOUND`). The **first** admin is created once via `POST /api/auth/setup` (alias `/bootstrap`) only while `users` is empty; afterwards it returns `409 BOOTSTRAP_COMPLETE`. Admins provision all other accounts through `/api/admin/users`, with a guard that the **last active admin** cannot be demoted, disabled, or deleted.

---

## Upload & download pipeline

### Upload (direct-to-R2)

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as Worker
    participant R as R2
    B->>B: Read file, extract metadata, SHA-256 (≤96 MiB)
    B->>W: POST /api/uploads/presign {kind, filename, contentType, size, sha256}
    W->>W: Validate format/size, create upload_intents row
    W-->>B: {uploadId, key, uploadUrl (15 min)}
    B->>R: PUT uploadUrl (bytes)
    B->>W: POST /api/books {fileUploadId, metadata…, fileHash}
    W->>R: HEAD object (verify size)
    W->>W: SHA-256 dedup → 409 DUPLICATE_FILE if exists
    W->>W: INSERT books (library_id default if omitted), link tags/shelves
    W-->>B: 201 book
```

- The Worker **never buffers book bytes**. It signs a **15-minute `PUT`** and records an **upload intent** (60-minute TTL).
- The browser extracts metadata and, for files **≤ 96 MiB**, computes **SHA-256** (`HASH_LIMIT_BYTES`). Bigger files skip hashing and dedup.
- On commit, the Worker verifies the intent is owned by the caller, unexpired, and points at the expected key; `HEAD`s R2 to check the size; enforces the **partial UNIQUE `file_hash`** to reject duplicates (`409 DUPLICATE_FILE`, `details.existingBookId`); then inserts the book (defaulting to the **default library** if none given).
- **Covers** use the same presign flow with `kind:'cover'` (requires a `bookId`; owner-or-admin). **Author photos** use `kind:'author-photo'`, return the **R2 key as `uploadId`** (no intent row), and are validated/`HEAD`ed by `PATCH /api/authors/:id`.
- `DELETE /api/uploads/:uploadId` aborts a pending upload and deletes the partial object (`409 UPLOAD_COMMITTED` if already committed).

### Download

- `GET /api/books/:id/download?disposition=inline|attachment` → `{ url, expiresAt, filename, contentType, size }`. The URL is a **5-minute presigned `GET`**; bytes flow browser↔R2.
- **Bulk download**: `POST /api/books/download-manifest { bookIds, disposition }` returns `{ files, totalSize }` (max 100 books, `413 BULK_TOO_LARGE` / `404 BOOKS_NOT_FOUND`). The browser then zips files **client-side** with `fflate` (3 concurrent fetches), using the File System Access API where available and a Blob fallback otherwise.
- ETag'd endpoints: `GET /api/books/:id/cover` (ETag `"{id}-{updated_at}"`, `304`, `Cache-Control: private, max-age=604800`), and author photos.

---

## R2 object layout

| Object | Key | Content types |
|---|---|---|
| Book file | `library/books/{bookId}/original.{epub\|pdf\|cbz}` | epub: `application/epub+zip`; pdf: `application/pdf`; cbz: `application/vnd.comicbook+zip` / `application/x-cbz` / `application/zip`. |
| Cover | `library/covers/{bookId}.{jpg\|png\|webp}` | `image/jpeg`, `image/png`, `image/webp`. |
| Author photo | `library/authors/{authorId}/photo.{ext}` | jpeg / png / webp. |

Files live in a **private** bucket; D1 stores only object keys. Presigning (SigV4 via `aws4fetch`, region `auto`) yields `https://{accountId}.r2.cloudflarestorage.com/{bucket}/{key}` with `X-Amz-Expires` capped at 604,800 s.

---

## Frontend architecture

The frontend is **plain ES modules with no build step**.

### Structure

| Path | Role |
|---|---|
| `frontend/index.html` | App shell + hash-router mount. |
| `frontend/reader.html` | Unified reader host. |
| `frontend/css/` | `tokens.css` (design tokens), `layout.css`, `reader.css`, `components/`. |
| `frontend/js/*.js` | ES modules: `app`, `api`, `auth`, `shell`, `store`, `library`, `libraries`, `book-detail`, `book-cards`, `upload`, `metadata`, `metadata-picker`, `metadata-priority`, `metadata-manager`, `shelves`, `magic-shelves`, `series`, `authors`, `notebook`, `share`, `download`, `stats`, `settings`, `admin`, `duplicates`, `home`, `ui`, `theme`, `icons`, `vendor`. |
| `frontend/js/reader/` | `adapter.js`, `adapter-pdf.js`, `adapter-epub.js`, `adapter-cbz.js`, `app.js`, `sidebar.js`, `sync.js`, `session-tracker.js`, `shortcuts.js`. |
| `frontend/functions/api/` | `/api/*` → Worker service binding. |
| `frontend/functions/s/` | Public share landing (`/s/{token}`). |

### Vendors, loaded lazily (no bundling)

- **`fflate` `@0.8.2`** — CBZ reading and client-side bulk zipping.
- **`pdfjs-dist` `4.4.168`** — PDF render + text layer.
- **`foliate-js`** — EPUB rendering (raced from `main`/`master` branches on jsDelivr, waits for `<foliate-view>` to be defined, 15 s timeout).

### Client-side metadata extraction

`frontend/js/metadata.js` reads the whole file into an `ArrayBuffer` and extracts title/authors/ISBN/etc. and an embedded cover. It hashes with `crypto.subtle` **before** handing the buffer to pdf.js (which may detach it), and only for files **≤ 96 MiB**. Formats map to content types: epub → `application/epub+zip`, pdf → `application/pdf`, cbz → `application/vnd.comicbook+zip`.

### Reader adapters

A shared `adapter.js` interface is implemented three ways (`adapter-epub`, `adapter-pdf`, `adapter-cbz`), driven by `reader/app.js`; `sidebar.js` renders Contents/Thumbnails/Bookmarks/Annotations; `shortcuts.js` handles keys; `session-tracker.js` records reading sessions for stats; `sync.js` persists progress.

### Progress sync (`sync.js`)

`ProgressSync` **debounces** writes (1200 ms, max 10 s), keeps **one in-flight** PATCH, resolves `409 PROGRESS_CONFLICT` by adopting server state unless a newer local edit is queued, queues offline payloads in `localStorage` **mirrored to IndexedDB** (`cloud-library-reader`), retries with backoff `[1,2,5,10,30]s`, flushes with `keepalive:true` on hide/unload, and broadcasts saved progress to other tabs over a `BroadcastChannel`.

### `foliate-js` safe-Blob workaround (`adapter-epub.js`)

Some **privacy/VPN/location-spoofing extensions** wrap `window.Blob` and inject markup when they see XML/XHTML MIME types, which corrupts EPUB internals and makes foliate's loader throw `SyntaxError: … The provided markup is invalid XML`.

The fix, `installSafeBlobFactory()`, replaces `window.Blob` **for the EPUB session** with a `SafeBlob` that, for XML types (`application/xhtml+xml`, `application/xml`, `text/xml`, `image/svg+xml`), builds a **typeless** `Blob(parts)` and then `.slice(0, size, type)` to stamp the real MIME type natively (falling back to `text/html; charset=utf-8`). All other blobs pass through unchanged. It's installed inside the EPUB `open()` path before foliate loads. This is why the reader survives extensions that would otherwise break it.

---

## Dispatch order & route mounting

Hono matches in registration order, so `worker/src/index.ts` mounts carefully:

```
/ (health) · /api/health · /api/auth · /api/settings
/api/admin/metadata   ← before /api/admin (so admin's use("*") can't shadow it)
/api/admin · /api/duplicates · /api/uploads
/api/books (books) · /api/shelves · /api/libraries · /api/metadata
/api/books (reading progress) · /api/reading · /api/dashboard · /api/stats
/api/books (bookmarks) · /api/bookmarks · /api/books (annotations) · /api/annotations
/api/tags · /api/books (tags) · /api/series · /api/authors
/api/notebook · /api/magic-shelves
/api/books (shares) · /api/shares · /api/share · /s
```

Several routers intentionally share the `/api/books` prefix (books, reading progress, bookmarks, annotations, tags, shares); because their sub-paths are disjoint, order is safe. `/api/admin/metadata` **must** precede `/api/admin`. Unknown routes (including `/api/auth/register`) return `404 NOT_FOUND`.
