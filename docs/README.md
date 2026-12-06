# Cloud Library Documentation

Cloud Library is a private, multi-user eBook manager and in-browser reader that runs entirely on the Cloudflare edge: a static frontend on **Cloudflare Pages**, a single **Cloudflare Worker** API (Hono + TypeScript), **Cloudflare D1** for relational data, and a private **Cloudflare R2** bucket for book files and covers.

There is no always-on server, no build step, and no bundler. If nobody is reading, you pay nothing.

This directory has two audiences. Pick the path that matches what you want to do.

---

## I want to use a library that already exists

→ **[User Guide](./user-guide.md)**

| Topic | Where |
|---|---|
| Signing in, your profile, sessions, password | [Signing in & account](./user-guide.md#signing-in--account) |
| Finding books: search, filters, sort, libraries, shelves, tags | [Browsing & organizing](./user-guide.md#browsing--organizing) |
| Uploading books (formats, limits, duplicate detection) | [Uploading books](./user-guide.md#uploading-books) |
| Editing metadata with the multi-provider picker | [Metadata editing](./user-guide.md#editing-metadata) |
| Reading EPUB / PDF / CBZ in the browser | [Reading](./user-guide.md#reading-in-the-browser) |
| Sharing a book | [Sharing](./user-guide.md#sharing-books) |
| Something's broken | [Troubleshooting](./user-guide.md#troubleshooting) |

---

## I want to self-host or develop Cloud Library

→ **[Deployment (self-hosting)](./deployment.md)** · **[Development & contributing](./development.md)**

| Guide | What it covers |
|---|---|
| **[Deployment](./deployment.md)** | Step-by-step setup on Cloudflare's free tier: D1, R2, CORS, secrets, Worker + Pages deploy, first admin. |
| **[Architecture](./architecture.md)** | Request flow, D1 schema reference, auth/session/CSRF, upload & download pipeline, frontend internals, the foliate-js Blob workaround. |
| **[API Reference](./api-reference.md)** | Every `/api` route, request/response envelopes, validation limits, and error codes. |
| **[Metadata Providers](./metadata-providers.md)** | The 7 providers, how parallel aggregation works, and how to add a new provider. |
| **[Migration from Grimmory](./migrating-from-grimmory.md)** | Moving an existing Grimmory/BookLore library in via the HTTP API. |
| **[Development](./development.md)** | Running locally, typechecking, JS syntax checks, code-style conventions. |

---

## Reading order for new self-hosters

1. **[Deployment](./deployment.md)** — get a working instance with an admin account.
2. **[User Guide](./user-guide.md)** — upload your first books and learn the workflow.
3. **[Metadata Providers](./metadata-providers.md)** — tune enrichment for your collection.
4. **[Architecture](./architecture.md)** / **[API Reference](./api-reference.md)** — when you want to understand or extend the system.

Moving an existing collection? See **[Migrating from Grimmory](./migrating-from-grimmory.md)** after step 1.

---

## Conventions used in these docs

- **`wrangler` is always called directly** (never `npx wrangler`). Examples omit `--profile`; multi-account users can append `--profile <name>`.
- **Size limits and TTLs are defaults**, overridable via env vars — see [Environment variables](./deployment.md#environment-variables).
- **Times** in the API are ISO-8601 UTC strings (stored internally as epoch milliseconds).
- **Money:** the whole stack fits in Cloudflare's free tiers for typical personal/family libraries; heavy storage or traffic may incur usage-based charges.

---

## Repository map

```text
frontend/            # Cloudflare Pages app (no build step)
  index.html         # app shell + hash router
  reader.html        # unified EPUB/PDF/CBZ reader
  css/               # tokens.css, layout.css, reader.css, components/
  js/                # ES modules (api, library, upload, metadata, share, ...)
  js/reader/         # adapter-{pdf,epub,cbz}.js, sync, sidebar, shortcuts
  functions/api/     # proxies /api/* to the Worker via the API service binding
  functions/s/       # public share landing page
worker/              # Cloudflare Worker API
  src/index.ts       # Hono app + route wiring
  src/routes/        # auth, books, uploads, metadata, shares, stats, ...
  src/lib/           # crypto, presign, storage, settings, metadata/providers/
  src/middleware/    # security (CSRF/headers) + auth
  migrations/        # D1 migrations 0001–0007
  wrangler.toml
docs/                # you are here
```

Back to the project overview: [`../README.md`](../README.md).
