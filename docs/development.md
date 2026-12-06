# Development & Contributing

This guide is for running Cloud Library locally and contributing to the codebase. It assumes you have already read the [Architecture](./architecture.md) overview and, if you need production setup, the [Deployment guide](./deployment.md).

The project is deliberately **simple to run**: a single Cloudflare Worker API, a static frontend with **no build step**, and a tiny Node helper that serves the frontend and proxies API calls. There is no bundler, no framework, and no root `package.json`.

---

## Table of contents

- [Prerequisites](#prerequisites)
- [Repository layout](#repository-layout)
- [1. Install Worker dependencies](#1-install-worker-dependencies)
- [2. Configure local secrets](#2-configure-local-secrets)
- [3. Apply migrations to the local D1 database](#3-apply-migrations-to-the-local-d1-database)
- [4. Run the Worker](#4-run-the-worker)
- [5. Run the frontend](#5-run-the-frontend)
- [6. Create the first admin account](#6-create-the-first-admin-account)
- [Typechecking and syntax checks](#typechecking-and-syntax-checks)
- [Frontend architecture](#frontend-architecture)
- [Pages Functions proxy](#pages-functions-proxy)
- [Code style conventions](#code-style-conventions)
- [Common local-dev problems](#common-local-dev-problems)

---

## Prerequisites

| Tool | Notes |
|---|---|
| **Node.js 18+** | Needed to run Wrangler, the local D1 emulation, and `dev-server.mjs`. |
| **Wrangler CLI v4+** | Installed as a `devDependency` of the Worker, so `npm install` in `worker/` is enough. Always invoke `wrangler` directly (never `npx wrangler`). Multi-account users can append `--profile <name>`. |
| **A Cloudflare account** | Only required when you need remote D1/R2 or to deploy. Pure local development runs against emulated D1 and does not need network access. |
| **`fflate`, `pdf.js`, `foliate-js`** | **Not installed locally.** The frontend lazy-loads these from a CDN at runtime (see [vendor.js](#vendor-lazy-loading)). This means local dev requires internet access the first time you open a book. |

Only the `worker/` directory has a `package.json`. The frontend is intentionally **zero-dependency** — open it with any static server.

---

## Repository layout

```text
cloud-library/
├── dev-server.mjs            # static server + /api,/s proxy for local frontend work
├── frontend/                 # Cloudflare Pages app — NO build step
│   ├── index.html            # app shell; loads js/app.js as a module
│   ├── reader.html           # unified reader; loads js/reader/app.js as a module
│   ├── css/
│   │   ├── tokens.css        # design tokens (colors, spacing, type)
│   │   ├── layout.css        # shell/sidebar/toolbar layout
│   │   ├── reader.css        # reader-only styles
│   │   └── components/       # per-feature component CSS (see below)
│   ├── js/                   # feature ES modules (see module map)
│   ├── js/reader/            # reader shell + format adapters
│   └── functions/            # Cloudflare Pages Functions (API proxy)
│       ├── api/[[path]].js   # forwards /api/* to the Worker
│       └── s/[[path]].js     # forwards /s/* (public share landing)
├── worker/                   # Cloudflare Worker API (Hono + TypeScript)
│   ├── src/
│   │   ├── index.ts          # Hono app + route wiring
│   │   ├── types.ts          # Env bindings, shared types
│   │   ├── routes/           # one router per feature area
│   │   ├── lib/              # crypto, presign, storage, D1 helpers, metadata/
│   │   └── middleware/       # security (CSRF/headers) + auth guards
│   ├── migrations/           # D1 migrations 0001–0007
│   ├── wrangler.toml.example # bindings, vars, [dev] port (copy to wrangler.toml)
│   ├── package.json
│   └── .dev.vars.example
└── docs/                     # this documentation
```

---

## 1. Install Worker dependencies

```bash
cd worker
npm install
cp wrangler.toml.example wrangler.toml   # then set database_id for remote databases
```

This installs the runtime deps (`hono`, `zod`, `aws4fetch`) and the dev toolchain (`wrangler`, `typescript`, `@cloudflare/workers-types`). `wrangler.toml` is git-ignored; `wrangler.toml.example` is the tracked template.

---

## 2. Configure local secrets

Copy the example file and fill in values:

```bash
cd worker
cp .dev.vars.example .dev.vars
```

`.dev.vars` is git-ignored. For **local-only** development against emulated D1/R2 you can start with a minimal file; R2 signing must be configured only if you want to exercise real uploads (see [Deployment → secrets](./deployment.md#5-set-worker-secrets)).

At minimum, set `APP_ORIGIN` so the CSRF/Origin check is exercised the same way it is in production:

```ini
# worker/.dev.vars (local dev)
APP_ORIGIN="http://localhost:8788,http://localhost:8787"
```

The full secret list (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, and optional `GOOGLE_BOOKS_API_KEY`, `HARDCOVER_API_TOKEN`, `OPENALEX_API_KEY`, `EMAIL_WEBHOOK_URL`, `EMAIL_WEBHOOK_SECRET`) is documented in [Deployment](./deployment.md#environment-variables).

> **Never commit `.dev.vars`.** It contains live R2 credentials once filled in.

---

## 3. Apply migrations to the local D1 database

Migrations live in `worker/migrations/` (`0001_init.sql` … `0007_metadata_manager_duplicates.sql`). Apply them to the local emulated database:

```bash
cd worker
npm run db:migrate:local
# equivalent to:
# wrangler d1 migrations apply cloud-library --local
```

Local D1 state is persisted under `worker/.wrangler/state/` and survives restarts. The equivalent remote command is `npm run db:migrate:remote` (requires `--remote`, i.e. a real D1 database).

---

## 4. Run the Worker

```bash
cd worker
npm run dev
# equivalent to: wrangler dev
```

Wrangler reads `worker/wrangler.toml`, which pins `[dev] port = 8787`. The API is then reachable at:

```text
http://localhost:8787/api/...
```

`wrangler dev` runs the Worker in the local `workerd` runtime with the D1 and R2 bindings from `wrangler.toml` (D1 is emulated locally; R2 operations require real credentials in `.dev.vars`).

---

## 5. Run the frontend

The frontend is static files. A tiny Node helper, `dev-server.mjs` at the repo root, serves `frontend/` and proxies API traffic so the browser sees a single origin:

```bash
# from the repository root (the server resolves `frontend/` relative to cwd)
node dev-server.mjs
# → Cloud Library running at http://localhost:8788
```

What it does:

- Serves files from `frontend/`, mapping `/` to `index.html` and falling back to `index.html` for unknown paths (SPA/hash-router behavior).
- Proxies **`/api/*`** and **`/s/*`** verbatim (method + headers) to **`127.0.0.1:8787`**, so the Worker must already be running.
- Sets sensible MIME types for `.html`, `.css`, `.js`, `.mjs`, `.json`, `.svg`, `.png`, `.jpg`, `.webp`, `.woff2`.
- Returns `502 "Worker not reachable on :8787"` if the Worker is down.

Open **http://localhost:8788** after both processes are running.

> Running the frontend on `:8788` while the proxy targets `:8787` is intentional: it mirrors how Cloudflare Pages + the Worker service binding behave in production (same-origin cookies, no CORS).

---

## 6. Create the first admin account

Registration is disabled. The **first** account is created through a one-time setup endpoint that only succeeds while the `users` table is empty. Because it is a `POST`, it is subject to the same-origin check, so you must send a matching `Origin` header:

```bash
curl -i -X POST http://localhost:8787/api/auth/setup \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://localhost:8787' \
  -d '{"email":"owner@example.com","password":"correct horse battery","displayName":"Owner"}'
```

Once an admin exists, use `/api/auth/login` (through the UI) and manage further accounts from the admin screen. See [API Reference → Auth](./api-reference.md#auth) for the full contract.

---

## Typechecking and syntax checks

### Worker (TypeScript)

The Worker is type-checked with `strict` mode (`worker/tsconfig.json` uses `noEmit`, `target: ES2022`, `module: ESNext`, `moduleResolution: Bundler`, and `@cloudflare/workers-types`):

```bash
cd worker
npm run typecheck          # = tsc --noEmit
# or, equivalently, if tsc is on PATH:
npx tsc --noEmit
```

Type errors are hard failures — the Worker is plain TypeScript compiled by Wrangler with no `any` escape hatches in application code.

### Frontend (plain ES modules)

The frontend has no compiler. To catch syntax errors in a module without executing it, use Node's built-in checker:

```bash
node --input-type=module --check frontend/js/app.js
node --input-type=module --check frontend/js/reader/app.js
```

`--check` parses the file and reports syntax errors, including bad `import`/`export` syntax, without running top-level code. This is the recommended quick gate before committing frontend changes.

---

## Frontend architecture

The frontend is a **hash-routed, no-build ES-module application**. `index.html` and `reader.html` each boot a single module entry point; everything else is imported from there.

### Entry points

| File | Boots | Purpose |
|---|---|---|
| `frontend/index.html` | `js/app.js` | App shell, hash router, library browsing, metadata, upload, settings, admin. |
| `frontend/reader.html` | `js/reader/app.js` | The unified Okular-style reader (EPUB / PDF / CBZ). |

Both HTML files inline a small pre-paint theme script so the correct color scheme is applied before CSS loads (avoids a flash of the wrong theme).

### Main modules (`frontend/js/`)

| Module | Responsibility |
|---|---|
| `app.js` | Shell bootstrap + hash router; wires all feature views. |
| `api.js` | `fetch` wrapper, `ApiError`, auth/`UNAUTHORIZED_EVENT`, typed `booksApi`/`settingsApi`. |
| `store.js` | Shared client state. |
| `auth.js` | Login, session, current-user handling. |
| `shell.js` | Sidebar/topbar layout, navigation. |
| `home.js` | Dashboard/home view. |
| `library.js` | Library grid, filtering, sorting. |
| `libraries.js` | Library management (create/rename/delete). |
| `book-cards.js` | Book card rendering. |
| `book-detail.js` | Book detail panel. |
| `upload.js` | Client-side upload pipeline (hash, presign, PUT, confirm). |
| `metadata.js` | Metadata editing UI + provider results. |
| `metadata-picker.js` | Multi-provider metadata search & merge picker. |
| `metadata-manager.js` | Bulk metadata tools. |
| `metadata-priority.js` | Provider priority editor. |
| `shelves.js` | Shelves (collections). |
| `magic-shelves.js` | Rule-based ("magic") shelves. |
| `series.js` | Series list & detail. |
| `authors.js` | Authors list & detail. |
| `notebook.js` | Notebook / notes. |
| `stats.js` | Reading statistics. |
| `duplicates.js` | Duplicate detection (admin). |
| `settings.js` | User settings & preferences. |
| `share.js` | Share link creation and landing. |
| `download.js` | Download / bulk download orchestration. |
| `admin.js` | Admin user management. |
| `theme.js` | Light/dark theme handling. |
| `icons.js` | Inline SVG icon set. |
| `ui.js` | Toasts, dialogs, small DOM helpers. |
| `vendor.js` | Lazy CDN loading of fflate / pdf.js / foliate-js. |

### Reader modules (`frontend/js/reader/`)

| Module | Responsibility |
|---|---|
| `app.js` | Reader shell: toolbar, sidebar tabs, progress sync, session tracking. |
| `adapter.js` | `BaseReaderAdapter` contract + adapter registry (`registerAdapter`, `createAdapter`). |
| `adapter-pdf.js` | PDF engine (pdf.js, `IntersectionObserver` virtualization). |
| `adapter-epub.js` | EPUB engine (foliate-js). |
| `adapter-cbz.js` | CBZ engine (fflate unzip + page rendering). |
| `sidebar.js` | Contents / Thumbnails / Bookmarks / Annotations sidebar. |
| `shortcuts.js` | Keyboard shortcuts + help overlay. |
| `sync.js` | Reading-progress sync (debounced, with backoff + conflict handling). |
| `session-tracker.js` | Active reading-time tracking while the tab is visible. |

### Adapter contract

Every format implements the `BaseReaderAdapter` interface and emits typed events:

```text
ready    { pageCount, format }                          document loaded
relocate { location, locationType, page, percentage }   settled position
settled  { ... }                                        observer went quiet
zoom     { percent, fitMode }                           zoom changed
error    { message }                                    unrecoverable load error
```

Adapters register themselves as an import side effect:

```js
registerAdapter("pdf", (context) => new PdfReaderAdapter(context));
```

The **PDF** adapter is imported statically in `reader/app.js`. The **EPUB** and **CBZ** adapters are loaded lazily via `OPTIONAL_ADAPTER_LOADERS`, so a reader session only downloads the engine for the format being opened:

```js
const OPTIONAL_ADAPTER_LOADERS = {
  epub: () => import("./adapter-epub.js"),
  cbz:  () => import("./adapter-cbz.js"),
};
```

Unknown formats resolve to `UnsupportedAdapter`, which renders a friendly notice instead of a blank viewport.

### Vendor lazy-loading

`vendor.js` fetches the browser-only libraries from the jsDelivr **ESM CDN on first use** and caches each import promise, so a batch of N files downloads the module once:

| Library | Source | Used by |
|---|---|---|
| **fflate** `0.8.2` | `fflate@0.8.2/esm/index.mjs` | CBZ unzip, bulk-download zipping (client-side). |
| **pdf.js** `4.4.168` | `pdfjs-dist@4.4.168/build/pdf.min.mjs` + matching `pdf.worker.min.mjs` | PDF adapter. |
| **foliate-js** | GitHub `view.js`, racing `@main` and `@master` | EPUB adapter; waits for `<foliate-view>` to define (15 s timeout). |

All three surface a **friendly error** (not a blank modal) when the CDN is unreachable or a module fails to register. There is no vendored bundle to update — bumping a version means editing the pinned URL in `vendor.js`.

> Because libraries load from a public CDN, offline development or an air-gapped environment cannot open books. This is a deliberate trade-off that keeps the repo build-free and small.

### CSS structure

Styles are plain CSS files linked from the HTML — no preprocessor, no CSS-in-JS. There are three layers:

- **`css/tokens.css`** — design tokens: color palette, spacing scale, radii, typography, theme variables.
- **`css/layout.css`** — app shell, sidebar, toolbar, responsive grid.
- **`css/reader.css`** — reader-only layout (only linked by `reader.html`).
- **`css/components/*.css`** — per-feature styles (`book-card`, `dialog`, `forms`, `metadata`, `settings`, `sidebar`, `series-authors`, `dashboard`, `notebook-magic`, `admin-tools`, `toolbar`, `slice3b`).

Add a new component stylesheet by creating it under `css/components/` and linking it in the relevant HTML file; keep it scoped with a feature class prefix.

---

## Pages Functions proxy

In production the frontend is served by **Cloudflare Pages**, and `/api/*` + `/s/*` are forwarded to the Worker through a **service binding** rather than a public fetch, keeping cookies same-origin:

```js
// frontend/functions/api/[[path]].js  (and functions/s/[[path]].js)
export function onRequest(context) {
  return context.env.API.fetch(context.request);
}
```

`API` is the service binding name configured in the Pages project (see [Deployment](./deployment.md)). Locally, `dev-server.mjs` performs the equivalent proxy to `127.0.0.1:8787`, so the same relative URLs work in both environments.

---

## Code style conventions

Cloud Library favors **small, explicit, dependency-light files** over clever abstractions.

- **Vanilla ES modules only** in `frontend/js/`. No framework, no bundler, no transpiler. Use native `import`/`export`, `fetch`, and Web APIs.
- **Zero-dependency frontend.** Don't add runtime npm packages to the browser code. If a heavy library is truly required, lazy-load it through `vendor.js` and document the pin.
- **Modular CSS.** One component concern per file under `css/components/`; reference tokens from `tokens.css` instead of hardcoding colors or spacing.
- **TypeScript in the Worker**, `strict` mode, no implicit `any`. Keep route handlers thin; put shared logic in `src/lib/` and per-area routers in `src/routes/`.
- **Small, well-commented files.** Comments should explain *why* (constraints, edge cases, trade-offs), not restate the code.
- **No placeholder stubs.** Do not commit `// TODO` scaffolding for core logic — implement it or leave it out.
- **One router per feature** in `worker/src/routes/`, mounted in `src/index.ts`. Validation lives with the route (Zod schemas) and error responses use the shared envelope from `src/lib/errors.ts` / `src/lib/response.ts`.

When you add an API surface, mirror it in [`api-reference.md`](./api-reference.md) and, if it changes storage or schema, in [`architecture.md`](./architecture.md).

### Adding a metadata provider

Metadata providers are modular. See [Metadata Providers → Adding a new provider](./metadata-providers.md#adding-a-new-provider) for the `defineProvider` contract, the registry edit in `worker/src/lib/metadata/registry.ts`, and the `enabled()` / key wiring rules.

---

## Common local-dev problems

| Symptom | Cause / fix |
|---|---|
| `502 "Worker not reachable on :8787"` at `localhost:8788` | The Worker isn't running. Start it with `npm run dev` in `worker/` first. |
| `403 FORBIDDEN` on `POST` from the browser | `APP_ORIGIN` in `worker/.dev.vars` doesn't include the frontend origin. Add `http://localhost:8788` (and `http://localhost:8787`). |
| `/api/auth/setup` returns a forbidden/duplicate error | An admin already exists, **or** the `Origin` header was missing. Send `-H 'Origin: http://localhost:8787'`. |
| `500 STORAGE_NOT_CONFIGURED` on upload/presign | R2 credentials (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`) are missing from `.dev.vars`. |
| Books won't open / "Could not load the PDF/EPUB library" | The CDN is unreachable or blocked. `vendor.js` loads `fflate`, `pdf.js`, and `foliate-js` from jsDelivr at runtime — ensure network access. |
| Changes to `worker/src` aren't picked up | Restart `wrangler dev`; some binding/config changes require a full restart rather than hot reload. |
| Local DB looks wrong after schema changes | Re-run `npm run db:migrate:local`, or delete `worker/.wrangler/state/` to reset the emulated database. |
| Stale frontend after editing HTML/CSS | Hard-refresh the browser (disable cache in DevTools). The dev server sends no aggressive cache headers, but the browser may still cache modules. |

---

Back to the [Documentation hub](./README.md) · Project overview: [`../README.md`](../README.md)
