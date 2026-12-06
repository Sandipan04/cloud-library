# Cloud Library — User Guide

This manual is for people using an existing Cloud Library instance. It covers signing in, organizing and finding books, uploading, editing metadata, reading in the browser, sharing, and fixing common problems.

> Looking to run your own instance? Start with [Deployment](./deployment.md).

## Contents

- [Signing in & account](#signing-in--account)
- [The home dashboard](#the-home-dashboard)
- [Browsing & organizing](#browsing--organizing)
- [Uploading books](#uploading-books)
- [Editing metadata](#editing-metadata)
- [Reading in the browser](#reading-in-the-browser)
- [Bookmarks, highlights, notes & the notebook](#bookmarks-highlights-notes--the-notebook)
- [Sharing books](#sharing-books)
- [Reading statistics](#reading-statistics)
- [Troubleshooting](#troubleshooting)

---

## Signing in & account

Cloud Library is a **private** library. There is **no public sign-up page** — an administrator creates your account and gives you an email address and a temporary password.

### Signing in

1. Open the library URL in a modern browser (Chrome, Edge, Firefox, or Safari).
2. Enter your **email** and **password**.
3. If your account was created with *must change password* (the default for new accounts) or an admin reset it, you'll be asked to **set a new password** before you can use the app.

Passwords must be **12–256 bytes** long and must differ from your current password.

> **First-run note for admins:** the very first account is created once through the one-time setup flow while the library is empty. After that, every account is provisioned from the admin area. See [Deployment → first admin](./deployment.md#7-create-the-first-admin).

### Your profile & sessions

Open **Settings → Account** (from the sidebar/user menu) to:

| Action | What it does |
|---|---|
| **Change display name** | Updates the name shown in the UI (1–80 characters). |
| **Change password** | Requires your current password; signs out all *other* sessions and rotates yours. |
| **View active sessions** | Lists devices/sessions with last-seen time. |
| **Revoke a session** | Signs that device out. You cannot revoke the session you're currently using (sign out instead). |
| **Sign out everywhere** | Revokes all sessions **except the one you're currently using**. Use **Sign out** to end this session too. |

Signing out clears the session cookie. Sessions last **30 days** by default; you're re-prompted when one expires.

---

## The home dashboard

The **Home** view is your starting point. It shows configurable sections:

- **Continue reading** — books you've started but not finished (excludes ones ≥99.5% read).
- **Recently added** — newest books in the library.
- **Discover** — a rotating selection.
- **Libraries** — quick cards for each library with a few cover thumbnails and book counts.
- **Stats snapshot** — total books, in-progress, finished this year, reading days this month, current streak.

You can **reorder or hide** dashboard sections from **Settings → Appearance/Home layout**. Your layout is saved to your account.

---

## Browsing & organizing

Cloud Library gives you four complementary ways to organize books. They stack: a book can be in a **library**, on several **shelves**, carry **tags**, and match **magic shelves**.

### Libraries (shared, hierarchical)

Libraries are **shared** across all users and managed by admins. They can be **nested one level deep**: a top-level library can contain sub-libraries, but a sub-library cannot contain further sub-libraries.

- **The default library** is named **“Library”**. It is the fallback: any book uploaded without choosing a library lands here, and it **cannot be deleted**.
- **Deleting a library** does not delete its books. Books (and any sub-libraries) are moved to the deleted library's **parent**, or to the **default library** if it had no parent.
- Books can optionally inherit **metadata provider priority** from their library (see [Editing metadata](#editing-metadata)).

Use the **library switcher** in the sidebar to jump between libraries; tick **include sub-libraries** to roll child counts and books into the parent view.

### Shelves (personal)

Shelves are **yours alone** — other users don't see them. Use them for reading lists, "to read", "favorites", and so on.

- Create, rename, reorder, and delete shelves from the **Shelves** area.
- **Add books** to a shelf from a book's detail view or with multi-select in a library.
- **Reorder** books within a shelf by dragging.
- Shelves show up to four cover thumbnails on their card.

### Tags (shared)

Tags are **library-wide labels** shared by everyone (e.g. `sci-fi`, `reference`, `owned`). They power cross-cutting filters.

- Add tags while editing a book, or bulk-apply them in the upload review table.
- A tag's creator or an admin can delete the tag.
- Applying tags to a book **replaces** that book's tag set with exactly what you submit — the UI always sends the full list.

### Magic shelves (personal, rule-based)

A **magic shelf** is a saved filter that updates automatically. Build rules from these fields:

| Field | Example operators |
|---|---|
| `format` | is / is not / in (`epub`, `pdf`, `cbz`) |
| `tag` | is / is not / contains / in / exists |
| `libraryId` | is / is not / in |
| `series` | is / is not / contains / exists |
| `author` | is / is not / contains / in / exists |
| `publisher` | is / is not / contains / exists |
| `progress` | is / is not (`none`, `in_progress`, `finished`) |
| `hasCover` / `hasDescription` | is true / is false / exists |
| `addedAfter` / `addedBefore` | on/after, on/before a date |

Combine rules with **match all (AND)** or **match any (OR)**; up to 50 rules. A live **preview count** shows how many books match before you save.

### Search, filter, and sort

The library view offers full-text search plus filters and sorting:

- **Search (`q`)** — matches titles, authors, series, ISBN, and more (up to 200 characters).
- **Filters** — by **library**, **shelf**, **tag**, **format**, **series**, and special filters such as **missing cover** or **missing description**, and **reading progress**.
- **Sort** — `added` (newest first by default), `title`, `author`, `last_read`, `file_size`, `series_index`; each **ascending or descending**.
- **Paging** — 1–100 books per page.

Series and Authors each have dedicated browse pages. Opening a **series** shows its books in order with a "next up" pointer; opening an **author** shows their catalogue and (optionally) a portrait and bio.

---

## Uploading books

Uploads are processed **in your browser** before anything leaves your device, then streamed directly to Cloudflare R2. The Worker only signs the transfer URLs.

### Supported formats & limits

| Format | Extension | Content type | Notes |
|---|---|---|---|
| EPUB | `.epub` | `application/epub+zip` | Best reading experience (reflowable). |
| PDF | `.pdf` | `application/pdf` | Fixed layout, text layer, virtualization. |
| CBZ | `.cbz` | `application/vnd.comicbook+zip` | Comic archives (image pages). |

- **Per batch:** up to **50 files**.
- **Per book:** **512 MiB** by default (configurable by your admin via `MAX_BOOK_BYTES`).
- **Covers:** JPEG, PNG, or WebP, **10 MiB** max.

### How to upload

1. Click **Upload** (or drop files onto the app). Only `.epub`, `.pdf`, and `.cbz` are accepted.
2. Cloud Library **extracts metadata and covers in your browser** — title, authors, ISBN, publisher, description, language, page count, and an embedded cover where present.
3. Review the editable table. You can fix titles/authors, add tags, and set the **target library** before committing.
4. Click **Upload**. Files upload **2 at a time**, up to 50 per batch, straight to R2. Failed items can be **retried individually**; cancelling an item aborts its transfer and frees the storage slot.
5. When each item is committed, the book appears in your library.

> If you don't pick a library, books go to the **default “Library”**.

### Duplicate detection (SHA-256)

To keep your library clean, Cloud Library fingerprints files with **SHA-256**:

- The browser hashes each file **before** upload (for files up to **96 MiB**; larger files skip the hash).
- If a book with the **same hash** already exists, the upload is rejected as a **duplicate**, and you're pointed at the existing book.
- Files without a hash (very large files) simply skip this automatic check.

Admins also have a **Duplicate Manager** that scans the whole library in three modes — **strict** (identical file hash), **balanced** (same normalized ISBN), and **aggressive** (same title + first author) — and can **merge** duplicates (keeping one, re-pointing bookmarks, tags, shelves, annotations, progress, and reading sessions) or **dismiss** a group so it stops appearing.

---

## Editing metadata

Open any book to see its detail view and the **Metadata** action. Metadata comes from seven providers, queried in parallel (see [Metadata Providers](./metadata-providers.md)).

### Searching providers

- Search by **title**, **author**, **ISBN**, or a free-text query.
- Results are aggregated from every enabled provider; one provider failing never blocks the others.
- **Provider filter chips** let you narrow results to specific sources. Each chip shows its provider label, and unavailable providers (e.g. a source missing an API key) are shown as disabled. Chips map to the `providers` request parameter (a comma-separated list of provider IDs).

### Applying metadata — non-destructive by design

The metadata picker compares **field by field**. You choose exactly what to copy; nothing is overwritten wholesale.

When you apply a proposal you pick a **mode**:

| Mode | Behavior |
|---|---|
| **Fill missing only** (`missing_only`) | Only writes fields that are currently empty. Safe default. |
| **Overwrite all** (`all`) | Replaces fields the proposal provides. |
| **When provided** (`when_provided`) | Writes a field only if the proposal actually supplied a value. |

**Locked fields** protect manual corrections: lock any of `title`, `subtitle`, `authors`, `isbn`, `publisher`, `publishedDate`, `language`, `pageCount`, `series`, `seriesIndex`, `description`, or `cover`, and refreshes will **skip** them unless you explicitly force the change.

### Covers

- **Fetch a cover** from a provider result — the image is proxied through the Worker and restricted to an allowlist of trusted image hosts (`https` only), so no third-party scripts or trackers load.
- **Upload your own cover** (JPEG/PNG/WebP, 10 MiB max).
- **Clear a cover** by removing it from the book.

Covers are served with long-lived caching and an ETag, so they load instantly on repeat visits.

### Batch refresh

Select multiple books (up to **20** at a time in the picker) and **Refresh metadata** to re-query providers for all of them. Locked fields are preserved.

---

## Reading in the browser

Open a book and choose **Read** to launch the unified reader. EPUB, PDF, and CBZ share one **Okular-style layout**:

- A **compact top toolbar**.
- A **collapsible left sidebar** with four tabs: **Contents**, **Thumbnails**, **Bookmarks**, and **Annotations**.
- A **status footer** showing reading progress, a sync indicator, theme toggle, typography controls, and fullscreen.

### Navigation & reading

| Format | Engine | Highlights |
|---|---|---|
| **EPUB** | `foliate-js` | Reflowable text, CFI locators, table of contents, highlights/notes. |
| **PDF** | `pdf.js` | Page virtualization via `IntersectionObserver`, text layer, page navigation. |
| **CBZ** | `fflate` | Image pages with automatic double-page spread. |

Common controls:

- **Page/scroll navigation** with arrow keys, Page Up/Down, and Space.
- **Jump to a chapter/page** from the sidebar Contents or Thumbnails.
- **In-document search** to find text within the book.
- **Keyboard shortcuts** (press `?` in the reader for the list).
- **Typography & theme**: choose a serif, sans, or **dyslexic** font, adjust font size, line height, page flow (paginated/scrolled), spread (single/double/auto), zoom, and fit mode. Theme can be light/dark/system plus OLED.

Your reader preferences are saved to your account and follow you across devices.

### Reading progress sync

Progress is saved automatically as you read:

- Writes are **debounced** (about 1.2 s after you stop, and at least every 10 s while reading).
- Progress syncs **across devices** using **last-write-wins** by client timestamp; if two devices disagree, the newer change wins.
- If you go **offline**, the newest position is queued locally and retried with backoff — it flushes when the tab is hidden or closed, and syncs to other open tabs.
- **Continue reading** on the home page always reflects your furthest current position.

### Downloading

From the book's detail view you can **Download** the original file. The Worker issues a short-lived presigned link (5 minutes) so the bytes stream directly from R2. For many books at once, use **bulk download**: the app builds a manifest and zips the files **in your browser**, using the File System Access API where available and falling back to a normal download.

---

## Bookmarks, highlights, notes & the notebook

While reading:

- **Bookmark** a location (page or CFI) with an optional label, note, and color.
- **Highlight** selected text and optionally attach a **note** and color.

All of these — plus bookmarks — collect into the unified **Notebook**, where you can:

- Filter by **type** (highlight / note / bookmark) and by **book**.
- **Search** across your annotations (up to 200 characters).
- **Export** your notes as **Markdown**.

---

## Sharing books

Share a single book with anyone — no account required for the recipient.

1. Open a book and choose **Share**.
2. Choose an **expiry**: at least **1 hour**, defaulting to **7 days**, capped by your admin (default **90 days** max).
3. Optionally set a **download limit**, a **recipient email**, and a **message**.
4. Deliver the link:
   - **Copy link** — a tokenized URL of the form `…/s/{token}`.
   - **WhatsApp** — opens a `wa.me` deep link pre-filled with the URL and message.
   - **Email** — sends via the configured relay, or falls back to your mail client (`mailto:`).

The recipient sees a friendly **public landing page** with the cover and title and can download the file (each download counts toward the limit). You can **revoke** a share at any time, and expired or revoked links stop working.

---

## Reading statistics

Open **Stats** to see:

- **Totals** for the selected range: **7d / 30d / 90d / 1y / all** (default 30d) — minutes read, sessions, current streak, and longest streak.
- **Breakdowns** by **format**, **library**, and **status** (unread / in progress / finished).
- **Sessions per day** for the range.

Stats are computed from reading sessions tracked automatically while you read. They're per-user and respect your local time zone.

---

## Troubleshooting

### The EPUB reader shows a blank page or throws an XML/markup error

Some **privacy, VPN, or location-spoofing browser extensions** wrap the `Blob` API and inject markup into XML/XHTML content, which corrupts EPUB internals. Cloud Library already includes a compatibility workaround, but if EPUB still fails:

1. **Disable** privacy/VPN/location-spoofing extensions for the library's domain, then reload.
2. Try an **Incognito/Private** window with extensions disabled to confirm.
3. Update the extension or the browser to the latest version.

PDF and CBZ reading are unaffected.

### The app looks stale, or a feature seems missing after an update

The frontend is plain ES modules and CSS with no build step, which browsers cache aggressively.

- Do a **hard refresh**: `Ctrl+Shift+R` (Windows/Linux) or `Cmd+Shift+R` (macOS).
- If it persists, clear the site's cached files (not cookies) and reload.

### The reader never finishes loading

The reader lazily loads its rendering libraries from the jsDelivr CDN. If they're blocked:

- **Allow `cdn.jsdelivr.net`** in your ad blocker / corporate proxy / network filter.
- Check your browser console for blocked-request errors and retry.

### An upload fails partway or says the file is too large

- Confirm the file is **EPUB/PDF/CBZ** and under the size cap (**512 MiB** per book by default).
- A **duplicate** message means an identical file already exists — open the existing book instead.
- If uploads fail immediately with a network/CORS error, the instance's **R2 CORS policy** may be misconfigured — ask your admin (see [Deployment → R2 CORS](./deployment.md#3-create-the-r2-bucket-and-cors)).

### Progress sometimes reverts between devices

Progress is **last-write-wins** by timestamp. If you read on an offline device and then open an older position elsewhere, the most recent *saved* change wins. Make sure the offline device reconnects and flushes (keep the tab open briefly, or reload) before switching.

### I was signed out unexpectedly

- Sessions expire after **30 days** (default).
- An admin may have **disabled your account**, **reset your password**, or you may have **signed out everywhere**.
- Changing your password intentionally signs out all other sessions.

If you're locked out, ask an administrator to reset your password.

---

See also: **[Metadata Providers](./metadata-providers.md)** for where the metadata comes from, and **[API Reference](./api-reference.md)** if you're integrating programmatically.
