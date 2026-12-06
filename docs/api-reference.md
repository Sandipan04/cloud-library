# API Reference

The Cloud Library Worker exposes a JSON REST API under `/api` (plus a public HTML share page at `/s`). This document is derived directly from `worker/src/routes/`.

> **Base URL.** In production the frontend calls `/api/*` same-origin, and a Pages Function forwards it to the Worker via the `API` binding. There is no public `*.workers.dev` route (`workers_dev = false`).

## Contents

- [Conventions](#conventions)
- [Auth](#auth)
- [Per-user settings](#per-user-settings)
- [Admin — users](#admin--users)
- [Admin — settings & stats](#admin--settings--stats)
- [Admin — metadata manager](#admin--metadata-manager)
- [Libraries](#libraries)
- [Books](#books)
- [Uploads / presign](#uploads--presign)
- [Metadata](#metadata)
- [Reading progress & sessions](#reading-progress--sessions)
- [Tags](#tags)
- [Shelves](#shelves)
- [Bookmarks & annotations](#bookmarks--annotations)
- [Dashboard](#dashboard)
- [Statistics](#statistics)
- [Series & authors](#series--authors)
- [Notebook](#notebook)
- [Magic shelves](#magic-shelves)
- [Duplicates (admin)](#duplicates-admin)
- [Sharing](#sharing)
- [Error codes](#error-codes)

---

## Conventions

### Envelopes

Successful single resources:

```json
{ "data": { "…": "…" } }
```

Paginated lists add a `pagination` object:

```json
{
  "data": [ /* … */ ],
  "pagination": { "page": 1, "perPage": 50, "total": 123, "totalPages": 3, "hasMore": true }
}
```

Errors:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "One or more fields are invalid.",
             "details": [{ "field": "title", "message": "Required" }] } }
```

`204 No Content` responses have an empty body.

### Auth & security

- Auth uses an **HttpOnly cookie** named `cl_session` (SameSite=Lax, Secure on HTTPS). It's set by `/api/auth/setup` and `/api/auth/login`.
- All **unsafe methods** (`POST`, `PUT`, `PATCH`, `DELETE`) must send an `Origin` (or matching `Referer`) in `APP_ORIGIN`, unless `APP_ORIGIN` is unset (local dev). A cross-site `sec-fetch-site` is rejected.
- Request JSON bodies are capped at **1 MiB** (`413 PAYLOAD_TOO_LARGE`).
- Timestamps in responses are **ISO-8601 UTC** strings.

### Auth tiers (per endpoint)

| Tier | Meaning |
|---|---|
| **public** | No session required. |
| **session** | A valid cookie session, even if a password change is pending. |
| **user** | Valid session **and** no pending password change (`requireAuth`). |
| **admin** | `role = admin`. |

### Common IDs

- The **default library** id is `00000000-0000-0000-0000-000000000001`.
- Book, library, shelf, tag, share, and upload-intent ids are UUIDs unless noted (author-photo `uploadId` is an R2 key).

---

## Auth

| Method | Path | Tier | Purpose |
|---|---|---|---|
| `POST` | `/api/auth/setup` | public | Create the first admin (one-time). |
| `POST` | `/api/auth/bootstrap` | public | Alias of `/setup`. |
| `POST` | `/api/auth/login` | public | Sign in, set cookie. |
| `POST` | `/api/auth/logout` | session | End current session. |
| `GET` | `/api/auth/me` | session | Current user + session expiry. |
| `PATCH` | `/api/auth/me` | user | Update display name. |
| `GET` | `/api/auth/sessions` | user | List active sessions. |
| `DELETE` | `/api/auth/sessions/:id` | user | Revoke a session. |
| `POST` | `/api/auth/logout-all` | user | Revoke all **other** sessions. |

- **`POST /api/auth/setup`** — body `{ email, password, displayName? }`. Succeeds only while `users` is empty; otherwise `409 BOOTSTRAP_COMPLETE`. Returns `201` with `{ data: { user, session: { expiresAt } } }` and sets the cookie.
- **`POST /api/auth/login`** — body `{ email, password }`. `401 INVALID_CREDENTIALS`, `403 ACCOUNT_DISABLED`. Returns `{ data: { user, session: { expiresAt } } }`.
- **`GET /api/auth/me`** — `{ data: { user, session: { expiresAt } } }`. The `user` object:

  ```json
  { "id": "…", "email": "…", "displayName": "…", "role": "admin|user",
    "isActive": true, "mustChangePassword": false,
    "createdAt": "…", "updatedAt": "…", "lastLoginAt": "…" }
  ```

- **`PATCH /api/auth/me`** — body `{ displayName }` (1–80 chars). Returns `{ data: { user } }`.
- **`GET /api/auth/sessions`** — `{ data: [ { id, createdAt, lastSeenAt, expiresAt, userAgent, current } ] }`.
- **`DELETE /api/auth/sessions/:id`** — `204`. `400 SESSION_CURRENT` (use logout), `404 SESSION_NOT_FOUND`.
- **`POST /api/auth/logout-all`** — revokes all sessions **except the current one**; `{ data: { revoked } }`.

---

## Per-user settings

| Method | Path | Tier | Purpose |
|---|---|---|---|
| `GET` | `/api/settings` | session | Load user + reader + dashboard settings. |
| `PATCH` | `/api/settings` | user | Update theme / reader / dashboard layout. |
| `POST` | `/api/settings/password` | session | Change password (rotates session). |

- **`GET /api/settings`** → `{ data: { theme, reader:{…}, dashboard:{ order, hidden }, updatedAt } }`.
  - `theme`: `light | dark | system`.
  - `reader`: `{ theme, fontSize(50–300), lineHeight(1–3), fontFamily(publisher|serif|sans|dyslexic), pageFlow(paginated|scrolled), spread(auto|single|double), zoom(0.25–5), fitMode(width|page|none), sidebarTab, sidebarWidth }`.
- **`PATCH /api/settings`** — body `{ theme?, reader?, ui?: { dashboard?: { order?, hidden? } } }`. Unspecified keys are preserved; the dashboard is normalized to a complete layout.
- **`POST /api/settings/password`** — body `{ currentPassword, newPassword }` (new: 12–256 bytes, must differ). On success revokes other sessions, rotates the current one, returns `{ data: { user, session: { expiresAt } } }`. `401 INVALID_CREDENTIALS` if the current password is wrong; `422 VALIDATION_ERROR` if unchanged.

---

## Admin — users

All **admin**.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/admin/users?q&role&isActive&page&perPage` | List users (`perPage ≤ 100`). |
| `POST` | `/api/admin/users` | Create a user. |
| `PATCH` | `/api/admin/users/:id` | Update role/status/name/password. |
| `POST` | `/api/admin/users/:id/reset-password` | Reset a password. |
| `DELETE` | `/api/admin/users/:id` | Delete a user. |

- **`POST /api/admin/users`** — `{ email, password, displayName?, role?(admin|user), mustChangePassword?(default true) }` → `201`. `409 EMAIL_IN_USE`.
- **`PATCH /api/admin/users/:id`** — `{ displayName?, role?, isActive?, mustChangePassword?, password? }`. Can't demote/disable yourself (`403 FORBIDDEN`); last active admin is protected (`403 LAST_ADMIN`). Password changes/disables revoke sessions.
- **`POST /api/admin/users/:id/reset-password`** — `{ password?, requireChange?(default true) }`. If `password` omitted, generates and returns `{ data: { temporaryPassword } }`.
- **`DELETE /api/admin/users/:id`** — `204`. Not self; last-admin guard.

---

## Admin — settings & stats

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/admin/settings` | Read app-wide settings. |
| `PATCH` | `/api/admin/settings` | Update app-wide settings. |
| `GET` | `/api/admin/stats` | Instance-wide counters. |

- **`PATCH /api/admin/settings`** accepts:
  ```json
  {
    "library": { "name": "…" },
    "metadataProviders": { "googleBooks": true, "openLibrary": true, "hardcover": true },
    "emailRelay": { "enabled": true, "fromName": "…" },
    "sharing": { "defaultExpiryDays": 7, "maxExpiryDays": 90 },
    "uploads": { "bulkMaxFiles": 50 }
  }
  ```
- **`GET /api/admin/stats`** → `{ data: { users:{total,active,admins}, books:{total,byFormat:{epub,pdf,cbz}}, storageBytes, activeShares, pendingUploads, shelves, annotations, bookmarks } }`.

---

## Admin — metadata manager

All **admin**.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/admin/metadata/facets?type=author\|tag\|series\|publisher` | Distinct values with counts. |
| `POST` | `/api/admin/metadata/rename` | Rename a value. |
| `POST` | `/api/admin/metadata/merge` | Merge several values into one. |
| `POST` | `/api/admin/metadata/delete` | Delete, reassigning or stripping. |

- **`POST …/rename`** — `{ type, from, to }`.
- **`POST …/merge`** — `{ type, sources: string[1..50], target }`.
- **`POST …/delete`** — `{ type, name, mode: 'reassign' | 'strip', target? }`.

---

## Libraries

| Method | Path | Tier | Purpose |
|---|---|---|---|
| `GET` | `/api/libraries` | user | Flat list with counts. |
| `POST` | `/api/libraries` | admin | Create a library. |
| `PATCH` | `/api/libraries/:id` | admin | Update a library. |
| `DELETE` | `/api/libraries/:id` | admin | Delete (reassigning contents). |

- **`GET /api/libraries`** → `{ data: [ { id, parentId, name, description, icon, position, bookCount, totalBookCount } ] }`.
- **`POST`** — `{ name(1–100), parentId?, description?(≤1000), icon?(≤100), position?(≥0) }`. `422 LIBRARY_DEPTH_EXCEEDED` (max depth 1), `409 LIBRARY_EXISTS`, `422 INVALID_LIBRARY_PARENT`.
- **`PATCH /:id`** — partial of the same fields.
- **`DELETE /:id`** — `204`. Default library protected (`400 DEFAULT_LIBRARY_PROTECTED`); books/sub-libraries move to the parent (or default library), then removal.

---

## Books

| Method | Path | Tier | Purpose |
|---|---|---|---|
| `GET` | `/api/books` | user | List/search/filter/sort (paginated). |
| `POST` | `/api/books` | user | Commit an uploaded book. |
| `GET` | `/api/books/:id` | user | Book detail. |
| `PATCH` | `/api/books/:id` | user | Edit metadata/covers/locks. |
| `DELETE` | `/api/books/:id` | owner/admin | Delete a book (+ R2 objects). |
| `GET` | `/api/books/:id/cover` | user | Cover image (ETag). |
| `GET` | `/api/books/:id/download` | user | Presigned download URL. |
| `POST` | `/api/books/download-manifest` | user | Bulk download manifest. |

### `GET /api/books` query

`q`(≤200) · `shelfId` · `magicShelfId` · `libraryId` · `includeChildren`(`true\|false\|1\|0`) · `tag`(≤100) · `format`(CSV `epub,pdf,cbz`) · `series`(≤300) · `sort`(`added\|title\|author\|last_read\|file_size\|series_index`) · `order`(`asc\|desc`) · `page`(≥1) · `per_page`(1–100) · `progress` · `missingCover` · `missingDescription`.

Returns a **paginated** list of book summaries (with tags and the caller's progress).

### `POST /api/books`

```json
{
  "fileUploadId": "uuid",
  "coverUploadId": "uuid|null",
  "title": "1–500",
  "subtitle": "≤500",
  "authors": ["≤200 each, ≤50"],
  "isbn": "normalized",
  "publisher": "≤300",
  "description": "≤50000",
  "publishedDate": "≤32",
  "language": "≤35",
  "pageCount": 0,
  "series": "≤300",
  "seriesIndex": 1.0,
  "format": "epub|pdf|cbz",
  "libraryId": "uuid?",
  "contentType": "…",
  "originalFilename": "≤255",
  "fileSize": 123,
  "fileHash": "64-hex?",
  "source": { "provider": "google_books|open_library|hardcover|manual", "id": "…" },
  "tags": ["≤50 chars each, ≤50"],
  "shelfIds": ["uuid", "… up to 100"]
}
```

Verifies the upload intent + R2 size, enforces SHA-256 dedup (`409 DUPLICATE_FILE`, `details.existingBookId`), defaults to the **default library** if `libraryId` is omitted. Returns `201` with the book detail.

### `PATCH /api/books/:id`

Partial of the create fields (no `fileUploadId`/`format`/`fileSize`), plus:

- `coverUploadId` — set a new cover (`null` clears; owner/admin only).
- `lockedFields` — string[] (≤25) naming fields to protect.
- `metadata` — object shallow-merged into the stored `metadata` JSON.
- `source` — provenance.

### Other book endpoints

- **`GET /api/books/:id`** → book detail.
- **`DELETE /api/books/:id`** → `204`; deletes R2 file/cover. Owner or admin only.
- **`GET /api/books/:id/cover`** → image with `ETag "{id}-{updated_at}"`, `304` on match, `Cache-Control: private, max-age=604800`. `404 COVER_NOT_FOUND`.
- **`GET /api/books/:id/download?disposition=inline|attachment`** → `{ data: { url, expiresAt, filename, contentType, size } }` (presigned `GET`, 5-minute expiry).
- **`POST /api/books/download-manifest`** — `{ bookIds: uuid[1..100], disposition? }` → `{ data: { files, totalSize } }`. `413 BULK_TOO_LARGE`, `404 BOOKS_NOT_FOUND`.

---

## Uploads / presign

| Method | Path | Tier | Purpose |
|---|---|---|---|
| `POST` | `/api/uploads/presign` | user | Presigned `PUT` + intent. |
| `DELETE` | `/api/uploads/:uploadId` | user | Abort an upload. |

**`POST /api/uploads/presign`**

```json
{ "kind": "book|cover|author-photo", "bookId": "uuid?", "filename": "…",
  "contentType": "…", "size": 123, "sha256": "64-hex?" }
```

Returns `201`:

```json
{ "data": { "uploadId": "…", "bookId": "uuid", "kind": "…", "key": "library/…",
            "uploadUrl": "https://…", "method": "PUT",
            "headers": { "Content-Type": "…" }, "expiresAt": "…" } }
```

Rules:

- **book**: filename `.epub/.pdf/.cbz` with matching content type (`415 UNSUPPORTED_FORMAT`), within `MAX_BOOK_BYTES` (`413 FILE_TOO_LARGE`).
- **cover**: requires `bookId`; uploader-or-admin (`403 FORBIDDEN`); `415` for non JPEG/PNG/WebP; `413` if over `MAX_COVER_BYTES`.
- **author-photo**: returns the **R2 key as `uploadId`** and creates **no** upload-intent row; validated later by `PATCH /api/authors/:id`.
- Reusing an in-flight `bookId` can yield `409 UPLOAD_CONFLICT`.

**`DELETE /api/uploads/:uploadId`** — marks the intent aborted and deletes the partial object; `409 UPLOAD_COMMITTED` if already committed, `404 UPLOAD_NOT_FOUND`.

---

## Metadata

| Method | Path | Tier | Purpose |
|---|---|---|---|
| `GET` | `/api/metadata/providers` | user | Providers + enabled state. |
| `GET` | `/api/metadata/priority?libraryId?` | user | Effective provider order. |
| `PUT` | `/api/metadata/priority` | admin | Set global/library priority. |
| `GET` | `/api/metadata/isbn/:isbn` | user | Look up by ISBN. |
| `GET` | `/api/metadata/search` | user | Search across providers. |
| `POST` | `/api/metadata/apply` | user | Apply a proposal to a book. |
| `GET` | `/api/metadata/cover?src=…` | user | Proxy a provider cover image. |

- **`GET /api/metadata/providers`** → `{ data: [ { id, label, enabled, allowedCoverHosts } ] }`.
- **`GET /api/metadata/priority`** → effective priority snapshot (`providerIds`, `source`).
- **`PUT /api/metadata/priority`** — `{ providerIds: string[]|null, libraryId?: uuid|null }`. Admin only.
- **`GET /api/metadata/isbn/:isbn`** — `?refresh&providers&libraryId` → `{ data: { isbn, merged, results, providers, cached } }`. Cache **24h**.
- **`GET /api/metadata/search`** — `q`, `title`, `author`, `isbn`, `limit`(1–30, default 10), `refresh`, `providers`, `libraryId`. Requires **≥1** of `q/title/author/isbn` (`422`); malformed ISBN alone → `400 INVALID_ISBN`. Cache **6h**. → `{ data: { query, results, providers, cached } }`.
- **`POST /api/metadata/apply`** —

  ```json
  { "bookId": "uuid",
    "proposal": { "title": "…", "authors": ["…"], "isbn": "…", "cover": "…" },
    "mode": "missing_only|all|when_provided",
    "source": { "provider": "…", "id": "…" },
    "metadata": { },
    "coverUploadId": "uuid|null",
    "forceLockedFields": ["…"] }
  ```

  Respects `locked_fields` unless listed in `forceLockedFields`. Returns the updated book detail.
- **`GET /api/metadata/cover?src=<url>`** — proxies an allowlisted `https` cover (≤4 redirects, ≤5 MiB, JPEG/PNG/WebP/GIF/AVIF). `400 INVALID_COVER_URL`, `502 COVER_FETCH_FAILED`, `413 COVER_TOO_LARGE`.

---

## Reading progress & sessions

| Method | Path | Tier | Purpose |
|---|---|---|---|
| `GET` | `/api/books/:id/progress` | user | Your progress for a book. |
| `PATCH` | `/api/books/:id/progress` | user | Save progress (last-write-wins). |
| `GET` | `/api/reading/continue` | user | Continue-reading list. |
| `POST` | `/api/reading/sessions` | user | Record reading sessions. |

- **`PATCH /api/books/:id/progress`** — `{ location?(≤2000), locationType?(page|cfi), page?(≥0), percentage?(0–100), clientUpdatedAt?, device?(≤120) }`. Requires **at least one** of `location`/`page`/`percentage`. Older `clientUpdatedAt` than stored → `409 PROGRESS_CONFLICT`.
- **`GET /api/reading/continue?limit=10(1–50)&includeCompleted`** → `{ data: [ { book, progress } ] }`. Excludes books ≥99.5% read unless `includeCompleted`.
- **`POST /api/reading/sessions`** — `{ sessions: [ { bookId, startedAt, endedAt(>startedAt), durationMs, pagesRead? } ] }` (1–20). Durations clamp to 6h. → `201 { data: { inserted } }`.

---

## Tags

| Method | Path | Tier | Purpose |
|---|---|---|---|
| `GET` | `/api/tags` | user | List tags with counts. |
| `POST` | `/api/tags` | user | Create (or return existing) tag. |
| `DELETE` | `/api/tags/:id` | creator/admin | Delete a tag. |
| `PUT` | `/api/books/:id/tags` | user | Replace a book's tag set. |

- **`GET /api/tags`** → `{ data: [ { id, name, color, bookCount, createdAt } ] }`.
- **`POST /api/tags`** — `{ name(1–100), color?(≤32) }`; returns existing (`200`) or creates (`201`).
- **`DELETE /api/tags/:id`** — `204`; creator or admin only (`403 FORBIDDEN`).
- **`PUT /api/books/:id/tags`** — `{ tags: string[≤50, ≤50 chars each] }`; **replaces** the full set.

---

## Shelves

All **user** (per-user).

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/shelves` | List shelves with counts + cover previews. |
| `POST` | `/api/shelves` | Create. |
| `GET/PATCH/DELETE` | `/api/shelves/:id` | Read / update / delete. |
| `GET` | `/api/shelves/:id/books` | Paginated books (`q,sort,order,page,per_page`). |
| `POST` | `/api/shelves/:id/books` | Add `{ bookIds: uuid[1..100] }` → `{ added, alreadyPresent }`. |
| `PATCH` | `/api/shelves/:id/books` | Reorder → `{ updated }`. |
| `DELETE` | `/api/shelves/:id/books/:bookId` | Remove one book (`204`). |

- **`POST /api/shelves`** — `{ name(1–100), description?(≤1000), position?(≥0) }`; `409 SHELF_EXISTS`.
- **`GET /api/shelves`** items: `{ id, name, description, position, bookCount, coverUrls(≤4), createdAt, updatedAt }`.

---

## Bookmarks & annotations

Bookmarks and annotations are **per-user** (each account sees only its own) and tied to a book. Locations are either `page` numbers (PDF/CBZ) or EPUB `cfi` strings.

### Bookmarks

| Method | Path | Tier | Purpose |
|---|---|---|---|
| `GET` | `/api/books/:id/bookmarks` | user | List your bookmarks for a book. |
| `POST` | `/api/books/:id/bookmarks` | user | Create a bookmark. |
| `PATCH` | `/api/bookmarks/:id` | user | Update label/note/color/page. |
| `DELETE` | `/api/bookmarks/:id` | user | Delete a bookmark. |

- **`POST /api/books/:id/bookmarks`** — `{ location(1–2000), locationType(page|cfi), page?(≥0), label?(≤500), note?(≤5000), color?(≤32) }`. Duplicate location → `409 BOOKMARK_EXISTS`.
- Missing bookmark on `PATCH`/`DELETE` → `404 BOOKMARK_NOT_FOUND`.

### Annotations

| Method | Path | Tier | Purpose |
|---|---|---|---|
| `GET` | `/api/books/:id/annotations` | user | List your annotations for a book. |
| `POST` | `/api/books/:id/annotations` | user | Create a highlight or note. |
| `PATCH` | `/api/annotations/:id` | user | Update text/note/color/extent. |
| `DELETE` | `/api/annotations/:id` | user | Delete an annotation. |

- **`POST /api/books/:id/annotations`** — `{ type(highlight|note), location(1–2000), endLocation?(≤2000), locationType(page|cfi), page?(≥0), selectedText?(≤20000), note?(≤20000), color?(≤32), rects?(≤500 geometry objects) }`. For `highlight`, `selectedText` carries the highlighted passage.
- Missing annotation on `PATCH`/`DELETE` → `404 ANNOTATION_NOT_FOUND`.

---

## Dashboard

**Tier:** user.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/dashboard` | Aggregated home-screen payload for the current user. |

**`GET /api/dashboard`** →

```json
{
  "data": {
    "continueReading": [ { "book": {}, "progress": {} } ],
    "recentlyAdded": [ {} ],
    "discover": [ {} ],
    "libraries": [
      { "id": "…", "name": "…", "bookCount": 12, "totalBookCount": 40, "coverUrls": ["…"] }
    ],
    "stats": {
      "totalBooks": 120, "inProgress": 4, "finished": 30, "finishedThisYear": 9,
      "byFormat": { "epub": 80, "pdf": 30, "cbz": 10 },
      "readingDaysThisMonth": 12, "currentStreakDays": 3
    },
    "layout": { "order": ["…"], "hidden": ["…"] }
  }
}
```

`libraries[].coverUrls` holds up to 4 cover URLs. `layout` reflects the user's saved dashboard arrangement (see [Per-user settings](#per-user-settings)).

---

## Statistics

**Tier:** user.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/stats` | Reading statistics for a time range. |

**`GET /api/stats?range=7d|30d|90d|1y|all&tzOffset=-840..840`**

- `range` defaults to `30d`.
- `tzOffset` is the client's timezone offset **in minutes** (e.g. `-330` for IST `UTC+5:30`), used to bucket sessions per local day. Valid range `-840..840`.

```json
{
  "data": {
    "totals": {
      "minutesRead": 540, "sessionsCount": 22,
      "currentStreakDays": 3, "longestStreakDays": 11
    },
    "byFormat": { "epub": 300, "pdf": 200, "cbz": 40 },
    "byLibrary": [ { "libraryId": "…", "name": "…", "minutes": 120 } ],
    "byStatus": { "unread": 10, "in_progress": 4, "finished": 30 },
    "sessionsPerDay": [ { "date": "2026-12-01", "minutes": 20, "count": 1 } ]
  }
}
```

---

## Series & authors

### Series

**Tier:** user.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/series` | Aggregate books into series (from the `series` metadata field). |

**`GET /api/series`** →

```json
{ "data": [ { "name": "…", "count": 6, "readCount": 2, "coverBookIds": ["…"], "nextBookId": "…" } ] }
```

- `coverBookIds` holds up to 3 book IDs for the cover stack.
- `nextBookId` is the next unread book (by `seriesIndex`).
- A book counts as read at **≥ 99.5%** progress.

### Authors

**Tier:** user.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/authors` | Author cards. |
| `GET` | `/api/authors/:idOrKey` | One author + their books. |
| `PATCH` | `/api/authors/:idOrKey` | Edit bio, sort name, links, photo. |
| `GET` | `/api/authors/:idOrKey/photo` | Stream the author photo from R2. |

- **`:idOrKey`** accepts the numeric author ID or the normalized key (trim → collapse whitespace → lowercase).
- **`GET /api/authors`** items: `{ id, name, nameKey, sortName, bookCount, bio, photoUrl }`.
- **`GET /api/authors/:idOrKey`** → `{ data: { author, books } }`.
- **`PATCH /api/authors/:idOrKey`** — `{ bio?(≤50000), sortName?(≤300), links?(≤25 items, key ≤64, value ≤2048), photoUploadId?(null clears) }`. `photoUploadId` comes from an upload presign with `kind: "author-photo"`.
- **`GET /api/authors/:idOrKey/photo`** streams the image with an `ETag`; missing → `404 AUTHOR_PHOTO_NOT_FOUND`.

---

## Notebook

**Tier:** user. A unified, paginated feed of the current user's highlights, notes, and bookmarks across all books.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/notebook` | Paginated annotations feed. |

**`GET /api/notebook?q=&type=&bookId=&limit=&cursor=`**

| Param | Rules |
|---|---|
| `q` | Optional free-text search, ≤ 200 chars. |
| `type` | One of `highlight`, `note`, `bookmark`. |
| `bookId` | Optional UUID to scope to a single book. |
| `limit` | `1–100`, default `50`. |
| `cursor` | Opaque cursor from the previous page (`createdAt:id`). Invalid → `400 INVALID_CURSOR`. |

→ `{ data: [ … ], meta: { nextCursor } }`. `nextCursor` is `null` on the last page.

---

## Magic shelves

**Tier:** user. Magic shelves are saved **rule-based** filters that auto-populate as the library changes (unlike manual shelves).

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/magic-shelves` | List your magic shelves. |
| `POST` | `/api/magic-shelves` | Create one. |
| `POST` | `/api/magic-shelves/preview` | Count matches for a filter without saving. |
| `PATCH` | `/api/magic-shelves/:id` | Update. |
| `DELETE` | `/api/magic-shelves/:id` | Delete. |
| `GET` | `/api/magic-shelves/:id/books` | Paginated matching books. |

- **`POST /api/magic-shelves`** — `{ name(1–100), icon?(≤64), filter, position?(≥0) }`; duplicate name → `409 MAGIC_SHELF_EXISTS`.
- **`POST /api/magic-shelves/preview`** — `{ filter }` → `{ data: { count } }`.

### Filter shape

```json
{
  "match": "all",
  "rules": [ { "field": "format", "op": "eq", "value": "epub" } ]
}
```

- `match`: `"all"` (AND) or `"any"` (OR). Max **50 rules**.
- **Fields:** `format`, `tag`, `libraryId`, `series`, `author`, `publisher`, `progress`, `hasCover`, `hasDescription`, `addedAfter`, `addedBefore`.
- **Operators:** `eq`, `neq`, `in`, `contains`, `exists`, `isTrue`, `isFalse`, `gte` — each field accepts a defined subset of these.

The filter is stored as JSON and compiled server-side into **parameterized SQL** (no string interpolation of user input).

---

## Duplicates (admin)

**Tier:** admin. Finds likely-duplicate books and merges them.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/duplicates?mode=strict|balanced|aggressive` | Grouped duplicate candidates (max 50 groups). |
| `POST` | `/api/duplicates/merge` | Merge a group into one book. |
| `POST` | `/api/duplicates/dismiss` | Hide a group from future scans. |

- **`GET /api/duplicates`** — `mode` defaults to `balanced`; dismissed groups are excluded.
- **`POST /api/duplicates/merge`** — `{ keepId, mergeIds: uuid[1..50], deleteFiles? }` → `{ data: { keptId, mergedCount } }`.
- **`POST /api/duplicates/dismiss`** — `{ groupKey(1–2000) }` → `204`.

---

## Sharing

Share links are time-limited, optionally download-capped, and can be revoked. **Management** endpoints require auth; **public** endpoints are open (used by the `/s/:token` landing page and its buttons).

### Manage (authenticated)

| Method | Path | Tier | Purpose |
|---|---|---|---|
| `POST` | `/api/books/:id/share` | user | Create a share link. |
| `GET` | `/api/books/:id/shares` | user | List links for a book. |
| `DELETE` | `/api/shares/:id` | owner/admin | Revoke a link. |
| `POST` | `/api/shares/:id/email` | owner/admin | Email the link (relay or `mailto:` fallback). |

- **`POST /api/books/:id/share`** — `{ expiresInSeconds?(3600..n), expiresAt?(ISO-8601 or epoch ms), maxDownloads?(1–1000|null), recipientEmail?, message?(≤2000) }`.
  - Minimum expiry is **1 hour** (`3600s`); the maximum is the admin's `sharing.maxExpiryDays` (default **7 days**, hard cap **90 days**). A `defaultExpiryExceedsMax` mismatch surfaces as a validation error.
  - Token is **32 random chars**; the public URL is `${origin}/s/{token}` (origin from `APP_ORIGIN` or the request).
  - Returns the share DTO: `{ id, bookId, token, url, expiresAt, maxDownloads, downloadCount, revokedAt, recipientEmail, createdAt, whatsappUrl, mailtoUrl }`.
- **`DELETE /api/shares/:id`** → `{ data: { revoked: true } }` (`SHARE_NOT_FOUND` if absent).
- **`POST /api/shares/:id/email`** — `{ to, message?(≤2000) }`.
  - With `EMAIL_WEBHOOK_URL` configured, POSTs to the relay (optional `EMAIL_WEBHOOK_SECRET` as `Bearer`) → `{ data: { delivered: true, method: "webhook" } }`; relay failure → `502 EMAIL_DELIVERY_FAILED`.
  - Otherwise returns `{ data: { delivered: false, method: "mailto", mailtoUrl } }` for the client to open.

### Public (no auth)

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/share/:token` | Book + share metadata JSON. |
| `GET` | `/api/share/:token/download` | Increment download count, return a fresh presigned file URL. |
| `GET` | `/api/share/:token/cover` | Stream the cover image. |
| `GET` | `/s/:token` | Open-Graph HTML landing page (not under `/api`). |

- **`GET /api/share/:token`** → `{ data: { book:{ id, title, subtitle, authors, description, format, fileSize, coverUrl }, share:{ expiresAt, maxDownloads, downloadCount, downloadsRemaining }, downloadUrl } }`.
- **`GET /api/share/:token/download`** atomically increments the counter (enforcing `maxDownloads`), then returns `{ data: { url, expiresAt, filename, contentType, size } }` — a short-lived (5 min) presigned URL.
- Expired or revoked links → **`410 SHARE_UNAVAILABLE`**; unknown token → **`404 SHARE_NOT_FOUND`**.
- **`GET /s/:token`** renders an HTML page with Open-Graph tags (for link previews) and buttons that call the `/api/share/...` endpoints.

---

## Error codes

All errors use the envelope `{ "error": { "code", "message", "details"? } }`. `details` is typically a `[{ field, message }]` array for validation failures.

| Code | HTTP | Meaning |
|---|---|---|
| `VALIDATION_ERROR` | 422 | Body/query failed schema validation. `details[]` lists offending fields. |
| `INVALID_JSON` | 400 | Request body was not valid JSON. |
| `UNAUTHENTICATED` | 401 | Missing or invalid session cookie. |
| `FORBIDDEN` | 403 | Authenticated but not allowed (owner/admin/role check). |
| `NOT_FOUND` | 404 | Unknown route or resource. |
| `INTERNAL_ERROR` | 500 | Unexpected server error. |
| `PAYLOAD_TOO_LARGE` | 413 | JSON body exceeded 1 MiB. |
| `SESSION_EXPIRED` | 401 | Session no longer valid. |
| `ACCOUNT_DISABLED` | 403 | User account is deactivated. |
| `PASSWORD_CHANGE_REQUIRED` | 403 | Must change password before continuing. |
| `INVALID_CREDENTIALS` | 401 | Wrong email/password. |
| `BOOTSTRAP_COMPLETE` | 409 | First-run admin already created. |
| `DUPLICATE_FILE` | 409 | Same `fileHash` already exists; `details.existingBookId`. |
| `FILE_TOO_LARGE` | 413 | File exceeds the size limit. |
| `UNSUPPORTED_FORMAT` | 415 | MIME/format not allowed. |
| `BOOK_NOT_FOUND` | 404 | No such book. |
| `LIBRARY_NOT_FOUND` | 404 | No such library. |
| `LIBRARY_EXISTS` | 409 | Sibling library with same name. |
| `LIBRARY_DEPTH_EXCEEDED` | 400 | Exceeded max nesting depth. |
| `DEFAULT_LIBRARY_PROTECTED` | 400 | Cannot modify/delete the default library. |
| `INVALID_LIBRARY_PARENT` | 400 | Parent must be top-level. |
| `SHELF_NOT_FOUND` | 404 | No such shelf. |
| `SHELF_EXISTS` | 409 | Duplicate shelf name. |
| `LAST_ADMIN` | 400 | Cannot remove/disable the last admin. |
| `EMAIL_IN_USE` | 409 | Email already registered. |
| `USER_NOT_FOUND` | 404 | No such user. |
| `TAG_NOT_FOUND` | 404 | No such tag. |
| `UPLOAD_NOT_FOUND` | 404 | Unknown upload ID. |
| `UPLOAD_CONFLICT` | 409 | Presign bookId already used. |
| `UPLOAD_COMMITTED` | 409 | Upload intent already committed. |
| `BOOKS_NOT_FOUND` | 404 | One or more books in bulk op not found. |
| `BULK_TOO_LARGE` | 413 | Bulk operation exceeded item limit. |
| `COVER_NOT_FOUND` | 404 | Book has no cover. |
| `PROGRESS_CONFLICT` | 409 | Client progress is older than stored. |
| `METADATA_UNAVAILABLE` | 502 | All metadata providers failed/timed out. |
| `INVALID_ISBN` | 400 | ISBN failed normalization/checksum. |
| `INVALID_COVER_URL` | 400 | Cover URL not on an allowed host. |
| `COVER_FETCH_FAILED` | 502 | Remote cover could not be fetched. |
| `COVER_TOO_LARGE` | 413 | Remote cover exceeds the size cap. |
| `SHARE_UNAVAILABLE` | 410 | Share expired, revoked, or exhausted. |
| `SHARE_NOT_FOUND` | 404 | Unknown share token/ID. |
| `SESSION_CURRENT` | 400 | Cannot revoke the current session via this endpoint. |
| `SESSION_NOT_FOUND` | 404 | No such session. |
| `STORAGE_NOT_CONFIGURED` | 500 | R2 binding/credentials missing. |
| `EMAIL_RELAY_NOT_CONFIGURED` | 400 | Email requested but no relay configured. |
| `DEFAULT_EXPIRY_EXCEEDS_MAX` | 400 | Admin default expiry exceeds the max. |
| `BOOKMARK_EXISTS` | 409 | Duplicate bookmark at the same location. |
| `BOOKMARK_NOT_FOUND` | 404 | No such bookmark. |
| `ANNOTATION_NOT_FOUND` | 404 | No such annotation. |
| `AUTHOR_NOT_FOUND` | 404 | No such author. |
| `AUTHOR_PHOTO_NOT_FOUND` | 404 | Author has no photo. |
| `MAGIC_SHELF_EXISTS` | 409 | Duplicate magic-shelf name. |
| `INVALID_CURSOR` | 400 | Malformed pagination cursor. |
