# Migrating from Grimmory / BookLore

This guide explains how to move an existing **Grimmory** (a.k.a. **BookLore**) library into Cloud Library. Grimmory is a self-hosted Java/Spring app; Cloud Library is a Cloudflare-Worker + D1 + R2 stack. Their schemas, ID spaces, file layouts, and storage backends are completely different, so migration is done **API-to-API** — read from the Grimmory REST API, upload into the Cloud Library REST API — rather than by copying database rows or R2 objects.

> **No migration script ships with this repository.** Cloud Library intentionally keeps the Worker tiny and free of file/zip parsing (see the architectural constraints in `AGENTS.md`), and a one-off ETL tool is deployment-specific. This page gives you the rationale, the exact target API contract, and a **reference skeleton** you run yourself (adapting credentials and field mapping).

## Why API-to-API instead of a database dump

| Concern | Database dump / file copy | API-to-API (this guide) |
|---|---|---|
| **IDs** | Grimmory uses numeric auto-increment IDs; Cloud Library uses UUIDs (books, libraries, shelves) generated server-side. | Let Cloud Library mint every ID; you never carry Grimmory IDs across. |
| **Schema** | `BookLoreUserEntity` / `BookEntity` relational tables vs. Cloud Library's flatter `books` table with JSON `authors`/`metadata`. | Map fields in the script; no SQL surgery. |
| **Storage backend** | Grimmory stores files on local disk / network share; Cloud Library stores them in **R2** and only ever issues **presigned URLs**. | Upload through the presign flow — no direct R2 credentials needed. |
| **Metadata** | Embedded metadata, sidecars, and provider caches scattered across tables. | Send normalized fields to `POST /api/books`; let the server own the record. |
| **Files & covers** | On-disk paths tied to the source filesystem. | Stream the bytes into R2 via presigned `PUT`s; covers are optional. |
| **Dedup & integrity** | No shared hash. | SHA-256 `fileHash` prevents re-importing the same file, with server-side enforcement. |

An API-driven migration is also **safe to re-run**: files that already exist are rejected by hash, so a partial run can be resumed by simply running it again.

## Prerequisites

- **Node.js 18+** (the skeleton uses global `fetch`, `crypto.subtle`, and top-level `await`).
- A running **Grimmory** instance and an account with **download permission** (the `downloadBook` endpoint is permission-gated).
- A deployed **Cloud Library** with an **admin** account, and its base URL (e.g. `https://library.example.com`).
- Your Cloud Library **`APP_ORIGIN`** value — you must send it as the `Origin` header on every mutating request (see [Origin & CSRF](#origin--csrf-protection)).
- Know the **target library UUID**. If you omit `libraryId`, books land in the default library `00000000-0000-0000-0000-000000000001` ("Library").

## The target contract (what the script calls)

The migration uses four Cloud Library endpoints. All are documented in full in [`api-reference.md`](./api-reference.md).

| Step | Endpoint | Purpose |
|---|---|---|
| Auth | `POST /api/auth/login` | Exchange admin email + password for a session **cookie**. |
| Presign | `POST /api/uploads/presign` | Reserve an object key and get a presigned R2 `PUT` URL. |
| Upload | `PUT <uploadUrl>` | Send raw file/cover bytes straight to R2 (not the Worker). |
| Create | `POST /api/books` | Create the book record; commits the upload intent. |

Covers use the same presign → `PUT` → reference pattern, drawn from `coverUploadId` on `POST /api/books`.

### Presign request/response

```http
POST /api/uploads/presign
Content-Type: application/json
Origin: https://library.example.com
Cookie: <session>

{
  "kind": "book",              // "book" | "cover"
  "filename": "Dune.epub",
  "contentType": "application/epub+zip",
  "size": 1234567,
  "sha256": "…64 hex…"         // optional; enables duplicate pre-check
}
```

```json
{
  "data": {
    "uploadId": "uuid",
    "bookId": "uuid",
    "kind": "book",
    "key": "library/books/<bookId>/original.epub",
    "uploadUrl": "https://<account>.r2.cloudflarestorage.com/…",
    "method": "PUT",
    "headers": { "Content-Type": "application/epub+zip" },
    "expiresAt": "2026-…Z"
  }
}
```

The presigned URL expires in **15 minutes**; send the exact `Content-Type` from `headers` when you `PUT`, or R2 rejects the signature.

### Create request (required fields)

`POST /api/books` is `.strict()` — unknown keys are rejected. Required/important fields:

| Field | Rules |
|---|---|
| `fileUploadId` | UUID from the presign call. |
| `title` | 1–500 chars. |
| `authors` | Array of strings, each ≤ 200 chars, max 50. |
| `format` | `epub` \| `pdf` \| `cbz`. |
| `contentType` | Must match the allowed MIME for the format (see [format detection](#magic-byte-format-detection)). |
| `originalFilename` | 1–255 chars. |
| `fileSize` | Positive integer (bytes). |
| `fileHash` | 64-char SHA-256 hex, or `null`. Enables dedup. |
| `libraryId` | UUID; defaults to the default library. |
| `coverUploadId` | UUID, `null`, or omitted. |
| `isbn` / `subtitle` / `publisher` / `description` / `publishedDate` / `language` / `pageCount` / `series` / `seriesIndex` / `tags` | Optional metadata (same limits as the API reference). |

A duplicate `fileHash` returns **`409 DUPLICATE_FILE`** with `details.existingBookId` — treat that as "already migrated", not an error.

### Source endpoints (Grimmory)

| Step | Endpoint | Notes |
|---|---|---|
| Login | `POST /api/v1/auth/login` `{ username, password }` | Returns `AccessTokenDto` (JWT). Send `Authorization: Bearer <accessToken>`. |
| Libraries | `GET /api/v1/libraries` | `[{ id, name, … }]`. |
| Books | `GET /api/v1/books?withDescription=true` | Full list of `Book` records with metadata. |
| File | `GET /api/v1/books/{bookId}/download` | Book file bytes (requires download permission). |
| Cover | `GET /api/v1/media/book/{bookId}/cover` | Cover image bytes, or `404` if none. |

## Running the migration

1. **Dry run first.** Log in to both systems, fetch the Grimmory book list, and print how many books/format counts you expect. Compare with the [verification counts](#verifying-in-d1) afterwards.
2. **Run the import** with a modest concurrency (2–4 workers). Cloudflare and R2 handle bursts, but sequential-ish uploads make failures easier to reason about.
3. **Re-run** if it stops midway — SHA-256 dedup skips anything already imported.
4. **Verify** counts and formats in D1 (below).

### Reference skeleton (Node.js, ESM)

Save as `migrate.mjs` and adapt the `CONFIG` block. It is intentionally minimal — extend the field mapping for the metadata you care about.

```js
// migrate.mjs — reference skeleton, NOT a supported product.
const CONFIG = {
  grimmory: {
    base: process.env.GRIMMORY_URL,      // e.g. https://grimmory.example.com
    username: process.env.GRIMMORY_USER,
    password: process.env.GRIMMORY_PASS,
  },
  cloud: {
    base: process.env.CLOUD_URL,          // e.g. https://library.example.com
    origin: process.env.CLOUD_ORIGIN,     // must equal the Worker's APP_ORIGIN
    email: process.env.CLOUD_EMAIL,
    password: process.env.CLOUD_PASS,
    libraryId: process.env.CLOUD_LIBRARY_ID || undefined, // omit → default library
  },
};

const UA = "CloudLibrary-Migrator/1.0";

/* ---------- helpers ---------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Detect the real file type from magic bytes — file extensions from a source
// system can lie, and the Worker validates contentType against the format.
function detectBookFormat(bytes) {
  const b = bytes;
  // PDF: "%PDF"
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) {
    return { format: "pdf", contentType: "application/pdf" };
  }
  // ZIP-based (EPUB / CBZ): "PK\x03\x04"
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) {
    // EPUB always contains a `mimetype` entry with "application/epub+zip" near
    // the start of the archive; CBZ is a plain comic zip.
    const head = new TextDecoder("latin1").decode(b.subarray(0, 4096));
    if (head.includes("application/epub+zip") || head.includes("EPUB")) {
      return { format: "epub", contentType: "application/epub+zip" };
    }
    return { format: "cbz", contentType: "application/vnd.comicbook+zip" };
  }
  return null; // unsupported — skip
}

function detectImageType(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  // RIFF....WEBP
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  return null;
}

/* ---------- authentication ---------- */
async function loginGrimmory() {
  const res = await fetch(`${CONFIG.grimmory.base}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ username: CONFIG.grimmory.username, password: CONFIG.grimmory.password }),
  });
  if (!res.ok) throw new Error(`Grimmory login failed: ${res.status}`);
  const token = await res.json();
  return token.accessToken || token.access_token || token.token;
}

async function loginCloud() {
  const res = await fetch(`${CONFIG.cloud.base}/api/auth/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": UA,
      Origin: CONFIG.cloud.origin,     // required for CSRF on unsafe methods
    },
    body: JSON.stringify({ email: CONFIG.cloud.email, password: CONFIG.cloud.password }),
  });
  if (!res.ok) throw new Error(`Cloud login failed: ${res.status}`);
  // Capture the session cookie (name varies; forward the whole Set-Cookie value).
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) throw new Error("No session cookie returned");
  return setCookie.split(";")[0]; // "session=…"
}

/* ---------- Cloud Library calls ---------- */
function cloudHeaders(cookie, extra = {}) {
  return {
    "User-Agent": UA,
    Origin: CONFIG.cloud.origin,       // required on POST/PUT/PATCH/DELETE
    Cookie: cookie,
    ...extra,
  };
}

async function presign(cookie, payload) {
  const res = await fetch(`${CONFIG.cloud.base}/api/uploads/presign`, {
    method: "POST",
    headers: cloudHeaders(cookie, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`presign ${res.status}: ${await res.text()}`);
  return (await res.json()).data;
}

async function putToR2(uploadUrl, bytes, contentType) {
  const res = await fetch(uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": contentType, "User-Agent": UA },
    body: bytes,
  });
  if (!res.ok) throw new Error(`R2 PUT ${res.status}`);
}

async function createBook(cookie, body) {
  const res = await fetch(`${CONFIG.cloud.base}/api/books`, {
    method: "POST",
    headers: cloudHeaders(cookie, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (res.status === 409) {
    const err = await res.json().catch(() => ({}));
    if (err?.error?.code === "DUPLICATE_FILE") {
      return { skipped: true, existingBookId: err.error.details?.existingBookId };
    }
  }
  if (!res.ok) throw new Error(`create ${res.status}: ${await res.text()}`);
  return { created: (await res.json()).data };
}

/* ---------- per-book migration ---------- */
async function migrateOne(book, gToken, cCookie) {
  // 1. Download the file bytes from Grimmory.
  const fileRes = await fetch(`${CONFIG.grimmory.base}/api/v1/books/${book.id}/download`, {
    headers: { Authorization: `Bearer ${gToken}`, "User-Agent": UA },
  });
  if (!fileRes.ok) return { skipped: true, reason: `download ${fileRes.status}` };
  const bytes = new Uint8Array(await fileRes.arrayBuffer());

  // 2. Detect the true format from magic bytes.
  const type = detectBookFormat(bytes);
  if (!type) return { skipped: true, reason: "unsupported format" };
  const hash = await sha256Hex(bytes);
  const filename = `${(book.title || "book").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 180)}.${type.format}`;

  // 3. Presign + upload the book file.
  const file = await presign(cCookie, {
    kind: "book",
    filename,
    contentType: type.contentType,
    size: bytes.byteLength,
    sha256: hash,
  });
  await putToR2(file.uploadUrl, bytes, type.contentType);

  // 4. Optionally migrate the cover.
  let coverUploadId = null;
  const coverRes = await fetch(`${CONFIG.grimmory.base}/api/v1/media/book/${book.id}/cover`, {
    headers: { Authorization: `Bearer ${gToken}`, "User-Agent": UA },
  });
  if (coverRes.ok) {
    const coverBytes = new Uint8Array(await coverRes.arrayBuffer());
    const imageType = detectImageType(coverBytes);
    if (imageType) {
      const cover = await presign(cCookie, {
        kind: "cover",
        bookId: file.bookId,
        filename: "cover",
        contentType: imageType,
        size: coverBytes.byteLength,
      });
      await putToR2(cover.uploadUrl, coverBytes, imageType);
      coverUploadId = cover.uploadId;
    }
  }

  // 5. Create the book record (commits the file + cover intents).
  return createBook(cCookie, {
    fileUploadId: file.uploadId,
    coverUploadId,
    title: book.title || "Untitled",
    authors: Array.isArray(book.authors) ? book.authors.map((a) => a.name ?? a).filter(Boolean) : [],
    isbn: book.isbn13 || book.isbn || null,
    publisher: book.publisher || null,
    description: book.description || null,
    publishedDate: book.publishedDate || null,
    language: book.language || null,
    pageCount: book.pageCount ?? null,
    series: book.seriesName || null,
    seriesIndex: book.seriesNumber ?? null,
    format: type.format,
    contentType: type.contentType,
    originalFilename: filename,
    fileSize: bytes.byteLength,
    fileHash: hash,
    libraryId: CONFIG.cloud.libraryId,
  });
}

/* ---------- main ---------- */
async function main() {
  const gToken = await loginGrimmory();
  const cCookie = await loginCloud();

  const listRes = await fetch(`${CONFIG.grimmory.base}/api/v1/books?withDescription=true`, {
    headers: { Authorization: `Bearer ${gToken}`, "User-Agent": UA },
  });
  const books = await listRes.json();
  console.log(`Found ${books.length} books in Grimmory`);

  let created = 0, skipped = 0, failed = 0;
  for (const book of books) {
    try {
      const result = await migrateOne(book, gToken, cCookie);
      if (result.created) created++;
      else skipped++;
      if (result.skipped) console.log(`skip ${book.id}: ${result.reason ?? "duplicate"}`);
    } catch (err) {
      failed++;
      console.warn(`FAIL ${book.id}: ${err.message}`);
    }
    await sleep(50); // be gentle on both APIs
  }
  console.log({ created, skipped, failed, total: books.length });
}

main().catch((err) => { console.error(err); process.exit(1); });
```

> The `book.*` field names in `migrateOne` are illustrative — inspect one `GET /api/v1/books/{id}` response from your Grimmory instance and map the real field names (Grimmory nests authors, series, etc.).

## Handling the tricky parts

### Origin & CSRF protection

Cloud Library rejects unsafe methods (`POST`, `PUT`, `PATCH`, `DELETE`) whose `Origin` (or `Referer`) is not in the **`APP_ORIGIN`** allowlist, and it rejects requests with `Sec-Fetch-Site: cross-site`. Since your script is not the browser, **you must set `Origin` to your `APP_ORIGIN`** on every mutating call (login, presign, create, delete). The presigned R2 `PUT` is *not* proxied through the Worker, but its URL was minted for your bucket, so the R2 CORS policy only needs the Cloud Library origin (see [`deployment.md`](./deployment.md#3-create-the-r2-bucket)).

### User-Agent

Send a stable `User-Agent` on every request (both Grimmory and Cloud Library). Some proxies and the R2 presigned `PUT` path behave better when it is set, and it makes your traffic identifiable in logs.

### Presigned uploads

Do **not** send files to the Worker. The flow is: `POST /api/uploads/presign` → `PUT` the bytes to the returned `uploadUrl` → reference the `uploadId` in `POST /api/books`. The presign `Content-Type` must equal the `PUT` `Content-Type`; a mismatch breaks the S3 signature. Presigns expire after **15 minutes** and intents after **60 minutes**, so upload promptly.

### Magic-byte format detection

The Worker derives the format from the **filename extension** and requires a **matching content type** (EPUB → `application/epub+zip`, PDF → `application/pdf`, CBZ → `application/vnd.comicbook+zip`, `application/x-cbz`, or `application/zip`). Since a source system's extension can be wrong, inspect the first bytes:

- `%PDF` → PDF
- `PK\x03\x04` + `application/epub+zip` in the archive head → EPUB
- other `PK\x03\x04` → CBZ

Pass the detected `format` **and** `contentType` together so the server-side validation passes. Use the same idea for covers (`FF D8` JPEG, `89 50 4E 47` PNG, `RIFF…WEBP`).

### Cover detection

Grimmory exposes covers at `GET /api/v1/media/book/{bookId}/cover` (may be `404`). Fetch them, upload as `kind: "cover"` against the **already-presigned book's `bookId`**, and pass the resulting `coverUploadId` to `POST /api/books`. If you skip covers, the reading experience still works — you can fetch covers later via the metadata picker.

### Deduplication

Compute **SHA-256** of the file bytes and send it as `fileHash`. Two layers protect you:

1. The presign accepts `sha256` and can be used for a pre-check.
2. `POST /api/books` returns **`409 DUPLICATE_FILE`** (with `details.existingBookId`) if that hash is already present — the `uq_books_file_hash` unique index enforces it at the DB level.

Because of this, re-running the migration is safe: already-imported files are skipped automatically.

## Verifying in D1

After a run, inspect the database with `wrangler d1 execute`. Replace `--remote` with `--local` to check your local dev database. Multi-account users can append `--profile <name>`.

```sh
# Total books migrated
wrangler d1 execute cloud-library --remote \
  --command "SELECT COUNT(*) AS books FROM books;"

# Counts by format (expect epub/pdf/cbz to add up to the total)
wrangler d1 execute cloud-library --remote \
  --command "SELECT format, COUNT(*) AS n FROM books GROUP BY format ORDER BY n DESC;"

# Books missing a file hash (should be 0 if your script always sends one)
wrangler d1 execute cloud-library --remote \
  --command "SELECT COUNT(*) AS no_hash FROM books WHERE file_hash IS NULL;"

# Books per target library
wrangler d1 execute cloud-library --remote \
  --command "SELECT library_id, COUNT(*) AS n FROM books GROUP BY library_id;"

# Cover coverage (how many have a cover uploaded)
wrangler d1 execute cloud-library --remote \
  --command "SELECT COUNT(*) AS with_cover FROM books WHERE cover_r2_key IS NOT NULL;"

# Spot-check a few rows
wrangler d1 execute cloud-library --remote \
  --command "SELECT title, format, file_size, file_hash FROM books ORDER BY created_at DESC LIMIT 10;"
```

Expected outcomes:
- `COUNT(*)` matches the number of books Grimmory reported (minus any deliberately skipped unsupported formats).
- The `format` breakdown is sane for your collection (mostly `epub`, some `pdf`/`cbz`).
- `no_hash` is `0` when the script always computes a hash.
- No duplicate `file_hash` rows exist (the unique index guarantees this).

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `403 FORBIDDEN: Request origin is not allowed` | Missing/incorrect `Origin` header on a mutating call. | Set `Origin` to the exact `APP_ORIGIN` value. |
| `403 FORBIDDEN: Cross-site requests are not allowed` | `Sec-Fetch-Site: cross-site` present. | Use a plain HTTP client (not a browser fetch with that header). |
| `401` on every Cloud call | Expired/missing session cookie. | Re-run `loginCloud()`; cookies expire per `SESSION_TTL_DAYS`. |
| `415 UNSUPPORTED_FORMAT` at presign/create | `contentType` doesn't match the format, or wrong extension. | Detect the format from magic bytes and send the matching MIME. |
| `413 FILE_TOO_LARGE` | File exceeds `MAX_BOOK_BYTES` (default 512 MiB). | Raise the Worker var or skip the file. |
| `409 DUPLICATE_FILE` | Already imported (same SHA-256). | Treat as skipped; not an error. |
| `403`/`401` from Grimmory | Download permission missing or JWT expired. | Use an account with download permission; refresh the token. |
| `R2 PUT 403 SignatureDoesNotMatch` | `Content-Type` differs from the presign. | Send the exact `Content-Type` from the presign `headers`. |

## Related

- [Deployment](./deployment.md) — set up D1, R2, secrets, and the Worker the migration targets.
- [API Reference](./api-reference.md) — full request/response shapes for uploads and books.
- [Architecture](./architecture.md) — why uploads go straight to R2 and how `fileHash` dedup works.
