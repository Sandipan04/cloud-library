# Cloud Library

**A serverless, zero-cost personal eBook library and web reader built entirely on the Cloudflare edge.**

![Cloudflare Pages](https://img.shields.io/badge/Cloudflare-Pages-F38020?logo=cloudflare&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)
![Cloudflare D1](https://img.shields.io/badge/Cloudflare-D1-F38020?logo=cloudflare&logoColor=white)
![Cloudflare R2](https://img.shields.io/badge/Cloudflare-R2-F38020?logo=cloudflare&logoColor=white)
![Vanilla JS](https://img.shields.io/badge/Frontend-Vanilla_JS-F7DF1E?logo=javascript&logoColor=black)
![No build step](https://img.shields.io/badge/Build_Step-None-2ea44f)
![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)

Cloud Library is a private, multi-user eBook manager: it catalogues EPUB, PDF, and CBZ files, enriches them from seven metadata sources, and reads them in a unified in-browser reader — all without a server to babysit. The frontend is plain HTML, CSS, and ES modules; the API is a single Cloudflare Worker backed by D1 (SQLite) and a private R2 bucket.

---

## Motivation

Self-hosted eBook managers such as **BookLore** and **Grimmory** are excellent. But they ask you to run an always-on server or VM — typically a Docker stack with MariaDB/MySQL behind a reverse proxy or tunnel. That means ongoing maintenance (upgrades, backups, TLS, database tuning), a monthly bill, and RAM/CPU overhead for a library you may only open a few times a week.

Cloud Library keeps the parts that matter — a personal library, multi-source metadata management, and a real in-browser reading experience — and moves them onto a **100% serverless, zero-cost Cloudflare stack**:

- **Cloudflare Pages** serves the static frontend (no build step, no bundler).
- **A single Cloudflare Worker** (Hono + TypeScript) serves the API.
- **Cloudflare D1** stores users, books, shelves, progress, and annotations.
- **Cloudflare R2** stores the book files and covers in a private bucket.

There is no always-on server to maintain, no database daemon to tune, and no reverse proxy to secure. If nobody is reading, you pay nothing.

---

## Key Features

### Libraries, shelves & organization
- **Hierarchical libraries** with per-library metadata provider priority.
- **Shelves** (per-user), library-wide **tags**, and rule-based **magic shelves** (AND/OR filters).
- **Series** and **authors** browsing with dedicated detail views.
- **Home dashboard** with configurable scrollers (continue reading, recently added, and more), reorderable/hideable sections, and a stats snapshot.
- **Reading statistics** with 7d/30d/90d/1y/all ranges, streaks, and format/library breakdowns.

### In-browser reader (EPUB · PDF · CBZ)
- **EPUB** via `foliate-js` (CFI locators, highlights, notes).
- **PDF** via `pdf.js` with `IntersectionObserver` virtualization and a text layer.
- **CBZ** via `fflate` (image pages with double-page auto).
- **Okular-style layout**: compact top toolbar, collapsible left sidebar with **Contents / Thumbnails / Bookmarks / Annotations** tabs, and a status footer (progress, sync indicator, theme, typography, fullscreen).
- **In-document search**, keyboard shortcuts, and typography themes (serif/sans/dyslexic).
- **Progress sync** across devices (last-write-wins by client timestamp), continue-reading, and reading-session tracking.
- **Bookmarks, highlights, and notes** with a unified **notebook** view, type filters, search, and **Markdown export**.

### Metadata management
- **7 providers** queried in parallel with `Promise.allSettled` — Google Books, Open Library, Hardcover, Crossref, OpenAlex, Gutendex, and the Library of Congress. One provider failing never fails the batch.
- **Per-library and global provider priority**, plus **per-field locks** so manual corrections survive refreshes.
- **Metadata picker** with provider filter chips, field-by-field comparison, "copy all"/"copy missing", cover transfer, and batch refresh.
- Results cached in `metadata_cache`; cover proxying restricted to an allowlist of hosts.

### Storage & deduplication
- **Presigned direct-to-R2 transfers**: the Worker only signs URLs (15-minute `PUT`, 5-minute `GET`) — book bytes never pass through Worker memory.
- **Bulk download** builds a manifest, then the browser zips files client-side with `fflate` (3 concurrent streams, File System Access API with Blob fallback).
- **SHA-256 deduplication**: the browser hashes each file; the API detects duplicates in **strict** (file hash), **balanced** (normalized ISBN), or **aggressive** (title + first author) mode.
- **Duplicate merge & dismiss** (admin-only), reparenting bookmarks, tags, shelves, annotations, progress, and sessions.

### Auth, admin & sharing
- **Private library**: no public registration (`/api/auth/register` intentionally returns `404`).
- **One-time bootstrap** (`POST /api/auth/setup`) creates the first admin only while the `users` table is empty.
- **PBKDF2-SHA256** password hashing with D1-backed HttpOnly cookie sessions, session listing/revocation, logout-all, and forced password change.
- **Admin user management** with a safeguard that the last active admin cannot be demoted, disabled, or deleted.
- **Expiring share links** with download caps, optional email/message, WhatsApp (`wa.me`) and email delivery (webhook relay or `mailto:` fallback), revocation, and a public landing page.
- **Themes**: system/light/dark plus OLED, responsive layout.

---

## Comparison: Cloud Library vs. Grimmory

| Dimension | Cloud Library | Grimmory |
|---|---|---|
| **Architecture & Hosting** | Static frontend on Cloudflare Pages + one Cloudflare Worker + D1 + R2. No server, no container, no reverse proxy. | Docker/JVM application (with MariaDB/MySQL) running on an always-on VM, home lab, or dedicated host behind a reverse proxy/tunnel. |
| **Cost & Maintenance** | Free within Cloudflare free tiers; pay-as-you-go beyond. No idle cost and effectively nothing to patch. | Ongoing VPS/lab cost and electricity; regular image, database, and OS maintenance. |
| **Storage & Database** | Private **R2** bucket for files/covers + **D1 (SQLite)** for metadata. | Local disk/volumes for files + **MariaDB/MySQL** for metadata. |
| **Formats & In-Browser Reader** | **EPUB, PDF, CBZ** with a unified Okular-style reader (Contents/Thumbnails/Bookmarks/Annotations, search, typography themes). No audiobooks. | EPUB, PDF, CBX readers **plus an audiobook player**. Broader format coverage and per-book reader overrides. |
| **Metadata Providers** | **7 providers in parallel** (Google Books, Open Library, Hardcover, Crossref, OpenAlex, Gutendex, LOC) with per-library priority and per-field locks. No Amazon/Goodreads scraping. | Very large provider set (including Amazon/Goodreads), a P1–P4 field-priority grid, sidecar files, metadata write-back, and cover cropping. Deeper automation and customization. |
| **Multi-User / Sync / OPDS / Kobo / Companion** | Multi-user accounts with admin roles, cross-device progress sync, share links, notebook, magic shelves, and reading stats. **No** Kobo/KOReader sync, OPDS, Komga API, OIDC/SSO, granular per-library permissions, audit logs, task scheduler, or SMTP providers. | Full **Kobo sync**, **KOReader sync**, **OPDS**, **Komga API**, OIDC/SSO, granular permissions, watch folders, a task manager/cron, audit logs, and SMTP email providers. |
| **Best Use Case** | A personal or family library you want to host for **free and forget** — browser reading, clean metadata, zero ops. | Power users with an always-on server who want audiobooks, e-reader/companion sync (Kobo, KOReader, OPDS), and deep automation. |

Cloud Library deliberately trades breadth for **zero-ops simplicity**. If you need audiobooks, Kobo/KOReader sync, OPDS, or SSO, Grimmory is the better fit today.

---

## Architecture Overview

```mermaid
flowchart TD
    Browser["Browser<br/>vanilla HTML / CSS / ES modules"]
    Pages["Cloudflare Pages<br/>frontend/ (static, no build)"]
    Fn["Pages Function<br/>functions/api/*"]
    Worker["Worker API<br/>Hono + TypeScript<br/>worker/src/index.ts"]
    D1[("Cloudflare D1<br/>SQLite · binding DB")]
    R2[("Cloudflare R2<br/>private bucket · binding BUCKET")]
    Providers["Metadata providers<br/>Google Books · Open Library · Hardcover<br/>Crossref · OpenAlex · Gutendex · LOC"]

    Browser -->|"GET / · /reader.html"| Pages
    Pages --> Browser
    Browser -->|"/api/* (same origin)"| Fn
    Fn -->|"API service binding"| Worker
    Worker -->|"SQL"| D1
    Worker -->|"presign (aws4fetch)"| R2
    Browser -->|"presigned PUT / GET<br/>(bytes never touch the Worker)"| R2
    Worker -->|"parallel fetch"| Providers
```

**How the pieces fit together**

- **Cloudflare Pages** serves `frontend/` as-is — there is no bundler or build command.
- **`frontend/functions/api/[[path]].js`** forwards every `/api/*` request to the Worker through an **`API` service binding**, keeping auth cookies same-origin (so no CORS in production).
- **The Worker** (`worker/src/index.ts`) mounts all routes under `/api` with Hono. It owns auth, validation, SQL against D1, and URL signing.
- **D1** holds the relational data; **R2** holds book files and covers. Uploads and downloads are **presigned** so large files stream directly between the browser and R2.

### Repository layout

```text
frontend/                  # Cloudflare Pages app (no build step)
  index.html               # app shell + hash-router mount
  reader.html              # unified EPUB/PDF/CBZ reader
  css/                     # tokens.css, layout.css, reader.css, components/
  js/                      # ES modules: app, api, library, upload, share, stats, ...
  js/reader/               # adapter-pdf.js, adapter-epub.js, adapter-cbz.js, sync, shortcuts
  functions/api/           # proxies /api/* to the Worker via the API binding
  functions/s/             # public share landing page

worker/                    # Cloudflare Worker API
  src/index.ts             # Hono app + route wiring
  src/routes/              # auth, books, uploads, metadata, shares, stats, ...
  src/lib/                 # crypto, presign, storage, settings, metadata/providers/
  src/middleware/          # security (CSRF/headers) + auth
  migrations/              # D1 migrations 0001–0007
  wrangler.toml.example    # copy to wrangler.toml
```

---

## Quick Start

> **Tooling rule:** call `wrangler` directly (never `npx wrangler`). Multi-account users can append `--profile <name>` to any command.

### Prerequisites
- A **Cloudflare account** with Workers, Pages, D1, and R2 enabled.
- **Node.js 20+** and npm.
- Wrangler authenticated (`wrangler login`; multi-account users can pass `--profile <name>`).
- An **R2 API token** (Object Read & Write) for presigned URLs.

### 1. Install dependencies and create your config
```sh
cd worker
npm install
cp wrangler.toml.example wrangler.toml   # then fill in database_id below
```

### 2. Create the D1 database
```sh
wrangler d1 create cloud-library
```
Copy the printed `database_id` into `worker/wrangler.toml`.

### 3. Create the R2 bucket
```sh
wrangler r2 bucket create cloud-library
```
The bucket stays private; the Worker only issues presigned URLs.

### 4. Configure local secrets
```sh
cp .dev.vars.example .dev.vars
```
Set at minimum `APP_ORIGIN`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_BUCKET_NAME`. Never commit `.dev.vars`.

### 5. Apply migrations
```sh
wrangler d1 migrations apply cloud-library --local
wrangler d1 migrations apply cloud-library --remote
```

### 6. Run locally
```sh
npm run dev          # wrangler dev (http://localhost:8787)
npm run typecheck    # tsc --noEmit
```

Create the first admin (one-time; requires a matching `Origin` header):
```sh
curl -i -X POST http://localhost:8787/api/auth/setup \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://localhost:8787' \
  -d '{"email":"owner@example.com","password":"correct horse battery","displayName":"Owner"}'
```

### 7. Deploy the Worker
```sh
wrangler secret put APP_ORIGIN
wrangler secret put R2_ACCOUNT_ID
wrangler secret put R2_ACCESS_KEY_ID
wrangler secret put R2_SECRET_ACCESS_KEY
# optional: EMAIL_WEBHOOK_URL, EMAIL_WEBHOOK_SECRET, HARDCOVER_API_TOKEN, METADATA_CONTACT_EMAIL

wrangler deploy
```

### 8. Deploy the frontend to Pages
- Create a Pages project whose output directory is `frontend/`.
- Add an **`API` service binding** pointing at the `cloud-library` Worker.
- Configure **R2 CORS** on the bucket to allow your Pages origin with `GET`, `PUT`, `HEAD`, and expose `ETag`, `Content-Length`, `Content-Range`, `Accept-Ranges`.

For the complete setup — including production secrets, custom domains, and troubleshooting — see **[docs/deployment.md](docs/deployment.md)**.

---

## Documentation Index

| Guide | Path | Contents |
|---|---|---|
| **User Guide** | [`docs/user-guide.md`](docs/user-guide.md) | Uploading, organizing, reading, annotations, sharing, and stats. |
| **Self-Hosting & Deployment** | [`docs/deployment.md`](docs/deployment.md) | D1/R2 setup, secrets, migrations, Pages + Worker deployment, R2 CORS. |
| **Architecture** | [`docs/architecture.md`](docs/architecture.md) | Request flow, D1 schema, R2 object layout, presigning, and security model. |
| **API Reference** | [`docs/api-reference.md`](docs/api-reference.md) | Every `/api` route, request/response envelopes, and error codes. |
| **Metadata Providers** | [`docs/metadata-providers.md`](docs/metadata-providers.md) | Provider configuration, priority, field locks, and caching. |
| **Migration from Grimmory** | [`docs/migrating-from-grimmory.md`](docs/migrating-from-grimmory.md) | Exporting and importing an existing Grimmory library. |
| **Development & Contributing** | [`docs/development.md`](docs/development.md) | Local workflow, project layout, conventions, and testing. |

---

## Screenshots

<!--
  Drop screenshots into docs/assets/ and uncomment the block below.

  Suggested files:
    docs/assets/home.png
    docs/assets/library.png
    docs/assets/reader-epub.png
    docs/assets/reader-pdf.png
    docs/assets/metadata-picker.png

  ![Home dashboard](docs/assets/home.png)
  ![Library view](docs/assets/library.png)
  ![EPUB reader](docs/assets/reader-epub.png)
  ![PDF reader](docs/assets/reader-pdf.png)
  ![Metadata picker](docs/assets/metadata-picker.png)
-->

_Screenshots will live in `docs/assets/`. This section is a placeholder until then._

---

## License & Acknowledgments

**License:** Released under the [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE) © 2026 Sandipan Samanta. See [NOTICE](NOTICE) for upstream attributions.

**Built with** (loaded lazily from an ESM CDN — no vendored bundles, no build step):

- **[foliate-js](https://github.com/johnfactotum/foliate-js)** — EPUB rendering and CFI navigation.
- **[PDF.js](https://mozilla.github.io/pdf.js/)** (`pdfjs-dist` 4.4.168) — PDF rendering and text layer.
- **[fflate](https://github.com/101arrowz/fflate)** (0.8.2) — ZIP reading (CBZ) and client-side bulk-download zipping.
- **[Hono](https://hono.dev/)** — the Worker API framework.
- **[zod](https://zod.dev/)** — request validation.
- **[aws4fetch](https://github.com/mhart/aws4fetch)** — SigV4 signing for R2 presigned URLs.

**Design & inspiration:** the UI follows the visual language of **Grimmory** ([grimmory-tools/grimmory](https://github.com/grimmory-tools/grimmory)), reimplemented in the vanilla HTML/CSS/JS stack; Cloud Library's design and features were inspired by and/or adapted from Grimmory under AGPL-3.0. Grimmory itself builds on **BookLore** ([booklore-app/booklore](https://github.com/booklore-app/booklore)), and its BookLore attribution is preserved in [NOTICE](NOTICE). Thanks also to the Cloudflare Pages, Workers, D1, and R2 teams for the platform that makes a zero-cost deployment possible.
