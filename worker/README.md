# Cloud Library — Worker (Slice 1: Backend Foundation)

Cloudflare Worker API for Cloud Library, built with **Hono + TypeScript**, **D1**
(SQLite) and a private **R2** bucket. This slice implements the private-library
auth model, admin/user settings, book and shelf CRUD, and R2 presigned
upload/download URLs.

> **Tooling rule:** always call `wrangler` directly — never `npx wrangler`.
> Multi-account users can append `--profile <name>` to any command.

## What is implemented

- One-time setup: `POST /api/auth/setup` (alias `POST /api/auth/bootstrap`).
  Works only while `users` is empty and creates the first **admin**.
  There is **no** `/api/auth/register` (it returns `404 NOT_FOUND`).
- Session auth: `POST /api/auth/login`, `POST /api/auth/logout`,
  `GET /api/auth/me`, plus `PATCH /api/auth/me`, session list/revoke, and
  logout-all. PBKDF2-SHA256 via Web Crypto, D1-backed HttpOnly cookie sessions.
- Middleware: `resolveSession`, `requireSession`, `requireAuth`
  (enforces `must_change_password`), and `requireAdmin`.
- Admin: `/api/admin/users` CRUD + password reset, `/api/admin/settings`,
  `/api/admin/stats`.
- User settings: `GET/PATCH /api/settings`, `POST /api/settings/password`.
- Books: list/create(commit upload)/detail/update/delete, cover serving,
  single download presign, bulk download manifest.
- Shelves: CRUD and membership add/reorder/remove.
- Uploads: `POST /api/uploads/presign` (direct PUT), `DELETE /api/uploads/:id`.

## Layout

```text
worker/
  migrations/0001_init.sql   # schema (source of truth)
  src/
    index.ts                 # app wiring, error envelope, 404
    types.ts                 # bindings + DTO/row types
    lib/                     # crypto, db helpers, validation, presign, settings
    middleware/              # security (CSRF/headers) + auth
    routes/                  # health, auth, settings, admin, uploads, books, shelves
  package.json
  tsconfig.json
  wrangler.toml.example      # copy to wrangler.toml
  .dev.vars.example
```

## Prerequisites

- Node.js 20+ and npm
- A Cloudflare account with Wrangler authenticated
  (`wrangler login` or `CLOUDFLARE_API_TOKEN` set). Multi-account users can
  pass `--profile <name>`.

## 1. Install dependencies and create your config

```sh
cd worker
npm install
cp wrangler.toml.example wrangler.toml   # then set database_id below
```

## 2. Create the D1 database

```sh
wrangler d1 create cloud-library
```

Copy the printed `database_id` into `wrangler.toml` (replace the placeholder
`00000000-0000-0000-0000-000000000000`).

## 3. Create the R2 buckets

```sh
wrangler r2 bucket create cloud-library
wrangler r2 bucket create cloud-library-preview
```

The bucket stays **private**. The Worker only issues presigned URLs; it never
serves a public bucket domain.

## 4. Configure secrets / local vars

```sh
cp .dev.vars.example .dev.vars
```

Fill in `.dev.vars`:

- `APP_ORIGIN` — the exact browser origin allowed to make unsafe requests
  (e.g. `http://localhost:8787`). Multiple origins can be comma-separated.
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` — from an R2 API
  token (Object Read & Write). These are required for presigned URLs even in
  local dev, because presigning uses the S3-compatible endpoint rather than the
  local R2 binding.
- `R2_BUCKET_NAME` — defaults to `cloud-library`.

`.dev.vars` is git-ignored; never commit it. In production, set the same values
with `wrangler secret put …` (see step 8).

## 5. Apply migrations

```sh
# local (miniflare) database
wrangler d1 migrations apply cloud-library --local

# remote (production) database
wrangler d1 migrations apply cloud-library --remote
```

## 6. Run locally

```sh
wrangler dev
```

The API listens on `http://localhost:8787` (configurable under `[dev]` in
`wrangler.toml`).

### Create the first admin (one-time)

`POST /api/auth/setup` only succeeds while `users` is empty. Because `APP_ORIGIN`
is configured, unsafe requests must send a matching `Origin` header:

```sh
curl -i -X POST http://localhost:8787/api/auth/setup \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://localhost:8787' \
  -c cookies.txt \
  -d '{"email":"owner@example.com","password":"correct horse battery","displayName":"Owner"}'
```

A second call (or once any user exists) returns `409 BOOTSTRAP_COMPLETE`.

### Sign in / inspect the session

```sh
curl -i -X POST http://localhost:8787/api/auth/login \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://localhost:8787' \
  -c cookies.txt \
  -d '{"email":"owner@example.com","password":"correct horse battery"}'

curl -s http://localhost:8787/api/auth/me -b cookies.txt
```

### Health check

```sh
curl -s http://localhost:8787/api/health
# {"data":{"status":"ok","version":"1.0.0","time":"…","d1":true,"r2":true}}
```

`r2` may report `false` if the bucket is unreachable; the endpoint still returns
`200`.

## 7. Type-check

```sh
npm run typecheck
# equivalent:
./node_modules/.bin/tsc --noEmit
```

## 8. Deploy

```sh
# Non-secret vars live in [vars]; secrets go through wrangler.
wrangler secret put APP_ORIGIN
wrangler secret put R2_ACCOUNT_ID
wrangler secret put R2_ACCESS_KEY_ID
wrangler secret put R2_SECRET_ACCESS_KEY
# optional email relay
wrangler secret put EMAIL_WEBHOOK_URL
wrangler secret put EMAIL_WEBHOOK_SECRET

wrangler deploy
```

## R2 CORS for direct browser transfers

Presigned PUT/GET requests go straight from the browser to R2. Apply CORS to the
bucket (dashboard → R2 → bucket → Settings → CORS), allowing your app origin:

```json
[
  {
    "AllowedOrigins": ["https://library.example.com"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag", "Content-Length", "Content-Range", "Accept-Ranges"],
    "MaxAgeSeconds": 3600
  }
]
```

Add `http://localhost:8787` to `AllowedOrigins` for local browser testing.

## Auth and access model (summary)

- **No public registration.** Only the one-time setup endpoint and admin
  provisioning (`/api/admin/users`) create accounts.
- Passwords are hashed with PBKDF2-SHA256 (100,000 iterations by default) and
  compared in constant time. The iteration count is upgraded on login when the
  target increases.
- The raw session token lives only in the `cl_session` HttpOnly, SameSite=Lax
  cookie (Secure over HTTPS). D1 stores only `SHA-256(token)`.
- `must_change_password = 1` allows only `GET /api/auth/me`,
  `POST /api/auth/logout`, `GET /api/settings`, and
  `POST /api/settings/password`; everything else returns
  `403 PASSWORD_CHANGE_REQUIRED`.
- The last active admin cannot be demoted, disabled, or deleted, and an admin
  cannot disable/delete their own account.
- Unsafe requests require a matching `Origin`/`Referer` when `APP_ORIGIN` is set,
  and `Sec-Fetch-Site: cross-site` is rejected.

## API quick reference

| Method | Path | Access |
|---|---|---|
| GET | `/api/health` | Public |
| POST | `/api/auth/setup`, `/api/auth/bootstrap` | Public (one-time) |
| POST | `/api/auth/login` | Public |
| POST | `/api/auth/logout` | Auth |
| GET / PATCH | `/api/auth/me` | Auth |
| GET | `/api/auth/sessions` | Auth |
| DELETE | `/api/auth/sessions/:id` | Auth |
| POST | `/api/auth/logout-all` | Auth |
| GET / PATCH | `/api/settings` | Auth |
| POST | `/api/settings/password` | Auth |
| GET / POST | `/api/admin/users` | Admin |
| PATCH / DELETE | `/api/admin/users/:id` | Admin |
| POST | `/api/admin/users/:id/reset-password` | Admin |
| GET / PATCH | `/api/admin/settings` | Admin |
| GET | `/api/admin/stats` | Admin |
| GET / POST | `/api/books` | Auth |
| GET / PATCH / DELETE | `/api/books/:id` | Auth |
| GET | `/api/books/:id/cover` | Auth |
| GET | `/api/books/:id/download` | Auth |
| POST | `/api/books/download-manifest` | Auth |
| GET / POST | `/api/shelves` | Auth |
| GET / PATCH / DELETE | `/api/shelves/:id` | Auth |
| GET | `/api/shelves/:id/books` | Auth |
| POST / PATCH | `/api/shelves/:id/books` | Auth |
| DELETE | `/api/shelves/:id/books/:bookId` | Auth |
| POST | `/api/uploads/presign` | Auth |
| DELETE | `/api/uploads/:uploadId` | Auth |

Responses use `{ "data": … }` (lists add `pagination`); errors use
`{ "error": { "code", "message", "details?" } }`. Unknown fields on writes are
rejected with `422 VALIDATION_ERROR`.

## Upload/download flow (why no bytes touch the Worker)

1. `POST /api/uploads/presign` validates the extension/content type/size, records
   a pending `upload_intents` row, and returns a 15-minute presigned PUT URL for a
   server-chosen key.
2. The browser `PUT`s the file/cover directly to R2 with the returned headers.
3. `POST /api/books` verifies the intent and an R2 `HEAD` (size match), then
   writes the book and links in one D1 batch. The Worker never parses the book.
4. `GET /api/books/:id/download` returns a 5-minute presigned GET URL with
   `response-content-disposition`/`response-content-type` signed in.

## Troubleshooting

- **`403 FORBIDDEN` on curl writes** — `APP_ORIGIN` is set; add
  `-H 'Origin: <APP_ORIGIN>'` (and run from the matching host).
- **`500 STORAGE_NOT_CONFIGURED` on presign** — `R2_ACCOUNT_ID`,
  `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY` are missing from `.dev.vars`.
- **Uploads succeed but commit returns `409 UPLOAD_MISMATCH`** — the browser must
  send exactly the returned `Content-Type`; the committed `fileSize` must equal
  the uploaded object size.
- **Local uploads point at real R2** — presigning always uses the configured S3
  endpoint. Set real R2 credentials to exercise the full flow locally.
