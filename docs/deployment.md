# Self-Hosting & Deployment

This guide takes you from zero to a working Cloud Library on **Cloudflare's free tier**: a D1 database, a private R2 bucket, the Worker API, and the Pages frontend, ending with your first admin account.

> **Tooling rule (this project):** call `wrangler` **directly** — never `npx wrangler`. Multi-account users can append `--profile <name>` to any command. All commands below assume you're in `worker/` unless noted.

## Contents

- [Prerequisites](#prerequisites)
- [Environment variables](#environment-variables)
- [1. Install dependencies](#1-install-dependencies)
- [2. Create the D1 database & apply migrations](#2-create-the-d1-database--apply-migrations)
- [3. Create the R2 bucket and CORS](#3-create-the-r2-bucket-and-cors)
- [4. Configure wrangler.toml](#4-configure-wrangertoml)
- [5. Set Worker secrets](#5-set-worker-secrets)
- [6. Deploy the Worker](#6-deploy-the-worker)
- [7. Create the first admin](#7-create-the-first-admin)
- [8. Deploy the frontend to Pages](#8-deploy-the-frontend-to-pages)
- [9. Optional: metadata API keys](#9-optional-metadata-api-keys)
- [10. Optional: email relay for shares](#10-optional-email-relay-for-shares)
- [Troubleshooting](#troubleshooting)

---

## Prerequisites

- A **Cloudflare account** with **Workers**, **Pages**, **D1**, and **R2** available.
- **Node.js 20+** and npm.
- **Wrangler** installed and authenticated:
  ```sh
  wrangler login
  ```
- An **R2 API token** (S3 API, Object Read & Write) — needed so the Worker can **presign** upload/download URLs. You'll create this in [step 3](#3-create-the-r2-bucket-and-cors).

> **Two kinds of R2 access.** The Worker uses an **R2 binding** (`BUCKET`) for small direct reads (covers, author photos, `HEAD` size checks). Presigned uploads/downloads use **S3 credentials** (`R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`) via SigV4. You need **both** configured.

---

## Environment variables

Non-secret defaults live in `worker/wrangler.toml` under `[vars]`. Secrets are set with `wrangler secret put` (production) or a local `.dev.vars` file.

| Variable | Kind | Default | Purpose |
|---|---|---|---|
| `APP_ORIGIN` | secret/vars | — | Comma/space-separated list of allowed browser origins (Pages domain, custom domain, `http://localhost:8787`). Enables **CSRF/CORS** checks and builds share URLs. **If unset, CSRF checks are skipped** (fine for local dev, unsafe in prod). |
| `R2_ACCOUNT_ID` | secret | — | Cloudflare account ID for the R2 S3 endpoint. |
| `R2_ACCESS_KEY_ID` | secret | — | R2 API token Access Key ID (S3). |
| `R2_SECRET_ACCESS_KEY` | secret | — | R2 API token Secret Access Key (S3). |
| `R2_BUCKET_NAME` | secret/vars | `cloud-library` | Bucket used for presigning. Falls back to `R2_BUCKET`, then `cloud-library`. |
| `SESSION_TTL_DAYS` | vars | `30` | Session lifetime in days (min 1). |
| `PBKDF2_ITERATIONS` | vars | `100000` | Password hash iterations. **Cloudflare caps PBKDF2 at 100,000**; higher values are clamped down. |
| `MAX_BOOK_BYTES` | vars | `536870912` (512 MiB) | Max size of a single book file. |
| `MAX_COVER_BYTES` | vars | `10485760` (10 MiB) | Max cover/author-photo size. |
| `MAX_BULK_BYTES` | vars | `5368709120` (5 GiB) | Max total size for a bulk-download manifest. |
| `GOOGLE_BOOKS_API_KEY` | secret (optional) | — | Raises Google Books quota. Without it, Google Books still works at anonymous limits. |
| `HARDCOVER_API_TOKEN` | secret (optional) | — | **Required for the Hardcover provider**; without it, Hardcover reports `not_configured` and is skipped. |
| `OPENALEX_API_KEY` | secret (optional) | — | Joins OpenAlex's polite pool for higher limits. |
| `EMAIL_WEBHOOK_URL` | secret (optional) | — | Enables share emails via a relay webhook. |
| `EMAIL_WEBHOOK_SECRET` | secret (optional) | — | Shared secret sent to the email relay. |
| `METADATA_USER_AGENT` | vars (optional) | `CloudLibrary/1.0` | Outbound User-Agent for metadata provider requests. |
| `METADATA_CONTACT_EMAIL` | vars (optional) | — | Contact address appended to the metadata User-Agent as `(+mailto:…)`. |

Values not listed are ignored. All size/TTL variables are overridable.

---

## 1. Install dependencies

```sh
cd worker
npm install
```

---

## 2. Create the D1 database & apply migrations

Create your local Wrangler config from the template, then create the database:

```sh
cp wrangler.toml.example wrangler.toml
wrangler d1 create cloud-library
```

Copy the printed **`database_id`** — you'll paste it into `wrangler.toml` in [step 4](#4-configure-wrangertoml).

Apply **all** migrations (they're idempotent and ordered `0001`–`0007`). Use `--local` for local testing and `--remote` for production:

```sh
# Local (used by `wrangler dev`)
wrangler d1 migrations apply cloud-library --local

# Production (the real D1 database)
wrangler d1 migrations apply cloud-library --remote
```

Check what's pending at any time:

```sh
wrangler d1 migrations list cloud-library --remote
```

The migrations create every table (users, sessions, books, libraries, shelves, tags, reading progress/sessions, bookmarks, annotations, shares, upload intents, metadata cache, authors, magic shelves, duplicate dismissals) and **seed the default library** (`Library`, id `00000000-0000-0000-0000-000000000001`) plus default `app_settings`. See [Architecture → Database schema](./architecture.md#database-schema-reference) for the full reference.

---

## 3. Create the R2 bucket and CORS

Create a **private** bucket:

```sh
wrangler r2 bucket create cloud-library
```

The bucket stays private — the browser never lists it; it only uses presigned URLs.

### R2 CORS policy

Browser uploads/downloads use **cross-origin** `PUT`/`GET` directly against R2, so the bucket needs a CORS policy that allows your frontend origin and **exposes the headers** the app relies on (range/ETag/length). In **R2 → your bucket → Settings → CORS Policy**, paste:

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

Replace `https://library.example.com` with your real Pages domain (e.g. `https://cloud-library.pages.dev`) **and** any custom domain. Add `http://localhost:8787` too if you test uploads locally against the remote bucket:

```json
[
  {
    "AllowedOrigins": [
      "https://library.example.com",
      "https://cloud-library.pages.dev",
      "http://localhost:8787"
    ],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag", "Content-Length", "Content-Range", "Accept-Ranges"],
    "MaxAgeSeconds": 3600
  }
]
```

> **Why these headers?** `ETag`/`Content-Length` verify uploads; `Content-Range`/`Accept-Ranges` let the PDF reader range-request pages. Missing `ExposeHeaders` causes readers and uploads to fail with opaque CORS errors.

### Create the R2 API token (S3 credentials)

In **R2 → Manage R2 API Tokens → Create API token**:

- **Permissions:** Object Read & Write.
- **Scope:** the `cloud-library` bucket (or all buckets).
- Copy the **Access Key ID**, **Secret Access Key**, and your **Account ID** — these become `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_ACCOUNT_ID`.

---

## 4. Configure `wrangler.toml`

Open `worker/wrangler.toml` and make sure the D1 `database_id` matches what `wrangler d1 create` printed. The key sections:

```toml
name = "cloud-library"
main = "src/index.ts"
compatibility_date = "2025-06-01"
workers_dev = false            # API is reachable only via the Pages service binding

[[d1_databases]]
binding = "DB"
database_name = "cloud-library"
database_id = "<paste-your-database-id>"
migrations_dir = "migrations"

[[r2_buckets]]
binding = "BUCKET"
bucket_name = "cloud-library"

[vars]
SESSION_TTL_DAYS = "30"
PBKDF2_ITERATIONS = "100000"
MAX_BOOK_BYTES = "536870912"
MAX_COVER_BYTES = "10485760"
MAX_BULK_BYTES = "5368709120"
R2_BUCKET_NAME = "cloud-library"

[dev]
port = 8787

[observability]
enabled = true
```

`workers_dev = false` keeps the Worker off the public `*.workers.dev` host; your frontend reaches it only through the **`API` service binding**. Leave it `false` in production.

---

## 5. Set Worker secrets

Set the required secrets (you'll be prompted to paste each value):

```sh
wrangler secret put APP_ORIGIN
wrangler secret put R2_ACCOUNT_ID
wrangler secret put R2_ACCESS_KEY_ID
wrangler secret put R2_SECRET_ACCESS_KEY
wrangler secret put R2_BUCKET_NAME        # optional; defaults to cloud-library
```

`APP_ORIGIN` should be the **exact** origin(s) your frontend is served from, comma- or space-separated:

```text
https://cloud-library.pages.dev,https://library.example.com
```

Include `http://localhost:8787` only if you also test locally against this deployed Worker.

> **Local dev instead of `secret put`:** create `worker/.dev.vars` from `.dev.vars.example` and fill in the same keys. Never commit `.dev.vars` (it's git-ignored).

---

## 6. Deploy the Worker

```sh
wrangler deploy
```

This publishes the API to the `cloud-library` Worker. Because `workers_dev = false`, it isn't publicly routable on its own — that's intentional. You'll wire the frontend to it next.

---

## 7. Create the first admin

There is **no public registration**. The first admin is created **once**, and only while the `users` table is empty.

**Option A — via the UI (recommended):** deploy the frontend first (step 8), open it, and the **first-run setup screen** appears. Enter an email and password — that account becomes the **super-admin**.

**Option B — via curl** (e.g. against local `wrangler dev`):

```sh
curl -i -X POST http://localhost:8787/api/auth/setup \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://localhost:8787' \
  -d '{"email":"owner@example.com","password":"correct horse battery","displayName":"Owner"}'
```

> The `Origin` header must be one listed in `APP_ORIGIN` (CSRF protection). If `APP_ORIGIN` is unset, the check is skipped.

After the first account exists, `/api/auth/setup` returns **409 `BOOTSTRAP_COMPLETE`**. Every subsequent account is created by an admin via the **Admin → Users** area (with an optional forced password change).

---

## 8. Deploy the frontend to Pages

The frontend is static (no build) plus **Pages Functions** that proxy `/api/*` to the Worker via a service binding.

1. **Create a Pages project** from your repo (or direct upload).
   - **Root directory:** `frontend`
   - **Build command:** *(none / empty)*
   - **Build output directory:** `frontend`
   
   This layout makes `frontend/functions/` the project's **Pages Functions** directory, so `/api/*` and `/s/*` are handled by the Functions in `frontend/functions/api/` and `frontend/functions/s/`.

2. **Add the `API` service binding** in **Pages → Settings → Functions → Service bindings**:
   - **Variable name:** `API`
   - **Service:** the `cloud-library` Worker (this same Worker).
   
   `frontend/functions/api/[[path]].js` forwards the incoming request: `return context.env.API.fetch(context.request);`. This keeps auth cookies **same-origin**, so there's no CORS in production.

3. **Set the Pages environment** (optional): if you want share URLs to point at a custom domain, add a variable if your Pages config requires it. `APP_ORIGIN` on the **Worker** is what ultimately governs CSRF and share-link origins.

4. **Bind a custom domain** (optional) in **Pages → Custom domains**, and add that origin to both `APP_ORIGIN` (Worker secret) and the R2 **CORS** `AllowedOrigins`.

5. **Redeploy** after changing bindings so the Function can see `env.API`.

> **No build step.** There is no bundler. `frontend/js/vendor.js` loads `fflate`, `pdf.js`, and `foliate-js` lazily from jsDelivr as ESM. Ensure your network/CSP allows `cdn.jsdelivr.net`.

---

## 9. Optional: metadata API keys

Metadata works out of the box with keyless providers (Google Books, Open Library, Crossref, OpenAlex, Gutendex, Library of Congress). To raise limits or enable keyed providers:

```sh
# Higher Google Books quota
wrangler secret put GOOGLE_BOOKS_API_KEY

# Enables the Hardcover provider (without it, Hardcover is skipped)
wrangler secret put HARDCOVER_API_TOKEN

# Optional OpenAlex polite pool
wrangler secret put OPENALEX_API_KEY
```

Admins can enable/disable Google Books, Open Library, and Hardcover, and set **provider priority**, from **Admin → Settings / Metadata**. See **[Metadata Providers](./metadata-providers.md)** for details, coverage, and rate limits.

---

## 10. Optional: email relay for shares

Share links work with a `mailto:` fallback even without a relay. To send share emails directly from the server:

```sh
wrangler secret put EMAIL_WEBHOOK_URL
wrangler secret put EMAIL_WEBHOOK_SECRET
```

Then enable the relay in **Admin → Settings → Email relay**. The Worker POSTs `{to, subject, message, url}` (plus the secret) to your webhook; point it at your mail provider's transactional endpoint.

---

## Troubleshooting

| Symptom | Likely cause & fix |
|---|---|
| `STORAGE_NOT_CONFIGURED` on upload/download | `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` missing or wrong. Re-run `wrangler secret put`. |
| Uploads fail with a CORS error in the console | R2 CORS missing your origin, missing `PUT`, or `ExposeHeaders` not set. Fix the bucket CORS policy. |
| `403 FORBIDDEN` on POST/PUT/PATCH/DELETE | `APP_ORIGIN` doesn't include the browser's origin, or the request is cross-site. Add the exact origin (scheme + host + port). |
| First-run setup returns `409 BOOTSTRAP_COMPLETE` | A user already exists. Sign in, or create accounts from **Admin → Users**. |
| `/api/*` returns 404 on Pages | The `API` service binding is missing or misnamed (must be `API`), or the Pages `functions/` directory wasn't deployed. |
| Reader never loads | jsDelivr blocked by CSP/ad-blocker/network. Allow `cdn.jsdelivr.net`. |
| Password hashing seems capped | This is expected: Cloudflare caps PBKDF2 at **100,000** iterations; higher `PBKDF2_ITERATIONS` values are clamped. |
| Sessions drop after redeploy | Sessions are D1-backed; redeploys don't clear them. If they do drop, check `SESSION_TTL_DAYS` and that the cookie is being set (HTTPS/`Secure`, same origin). |
| Changed `wrangler.toml` vars but nothing changed | `[vars]` require a redeploy (`wrangler deploy`) or a local `npm run dev` restart. Secrets update immediately on `secret put`. |

---

Next steps:

- **[User Guide](./user-guide.md)** — upload your first books.
- **[Migrating from Grimmory](./migrating-from-grimmory.md)** — import an existing library.
- **[Architecture](./architecture.md)** — understand what you just deployed.
