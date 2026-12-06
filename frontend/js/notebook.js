/**
 * notebook.js — the unified Notebook view (`#/notebook`).
 *
 * One place for every highlight, note and bookmark across the library:
 *   - debounced full-text search (`q`),
 *   - type filter chips (highlight / note / bookmark),
 *   - a per-book filter dropdown built from the books we have already seen,
 *   - a grouped-by-book list with color swatches and "Jump to reader" links,
 *   - and a fully client-side Markdown export (no Worker work).
 *
 * Data comes from `GET /api/notebook`, which is cursor-paginated:
 *   { data: NotebookItem[], meta: { nextCursor } }
 */

import { notebookApi } from "./api.js";
import { icon } from "./icons.js";
import { debounce, escapeHtml, formatDate, toast } from "./ui.js";

const PAGE_SIZE = 50;
const EXPORT_PAGE_SIZE = 100;
const EXPORT_MAX_PAGES = 40;

/** Per-type presentation: icon + human label. */
const TYPE_META = {
  highlight: { icon: "pencil", label: "Highlight" },
  note: { icon: "info", label: "Note" },
  bookmark: { icon: "bookmark", label: "Bookmark" },
};

/** Filter chips in display order. Empty value means "all types". */
const TYPE_FILTERS = [
  { value: "", label: "All" },
  { value: "highlight", label: "Highlights" },
  { value: "note", label: "Notes" },
  { value: "bookmark", label: "Bookmarks" },
];

/* ------------------------------------------------------------------------- */
/* Pure helpers                                                              */
/* ------------------------------------------------------------------------- */

/** Accept only well-formed CSS colors before dropping them into inline style. */
function safeColor(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(text)) return text;
  if (/^rgba?\(\s*[\d.\s%,/]+\)$/i.test(text)) return text;
  if (/^hsla?\(\s*[\d.\s%,/deg]+\)$/i.test(text)) return text;
  return "";
}

/** Coerce an `authors` field (array or string) into a display string. */
function normalizeAuthors(authors) {
  if (Array.isArray(authors)) return authors.filter(Boolean).join(", ");
  return String(authors || "").trim();
}

/** Human label for an item's reading location. */
function locationLabel(item) {
  if (item.page !== undefined && item.page !== null && item.page !== "") {
    return `Page ${item.page}`;
  }
  if (item.location) return String(item.location);
  return "";
}

/** Build the reader deep link for a single annotation. */
export function jumpHref(item) {
  const params = new URLSearchParams();
  if (item.bookId) params.set("id", item.bookId);
  const location = item.location ?? item.page;
  if (location !== undefined && location !== null && location !== "") {
    params.set("loc", String(location));
  }
  return `reader.html?${params.toString()}`;
}

/** `YYYY-MM-DD` without relying on locale formatting. */
function todayStamp(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Group items by book, preserving the server's ordering (which is already
 * newest-first) and the order in which each book first appears.
 *
 * @returns {Array<{bookId:string, bookTitle:string, authors:any, items:object[]}>}
 */
function groupByBook(items) {
  const groups = new Map();
  for (const item of items) {
    const key = item.bookId || `unknown:${item.bookTitle || ""}`;
    if (!groups.has(key)) {
      groups.set(key, {
        bookId: item.bookId,
        bookTitle: item.bookTitle || "Untitled",
        authors: item.authors,
        items: [],
      });
    }
    groups.get(key).items.push(item);
  }
  return Array.from(groups.values());
}

/** Metadata line: "Page 12 · Jan 5, 2026, 10:00 AM". */
function metaLine(item) {
  return [locationLabel(item), formatDate(item.createdAt, true)]
    .filter(Boolean)
    .join(" · ");
}

/* ------------------------------------------------------------------------- */
/* Markdown export                                                           */
/* ------------------------------------------------------------------------- */

/** Build the Markdown export string from a complete list of items. */
export function buildMarkdown(items, date = new Date()) {
  const lines = [`# Notebook export — ${todayStamp(date)}`, ""];

  if (!items.length) {
    lines.push("_No annotations to export._", "");
    return lines.join("\n");
  }

  for (const group of groupByBook(items)) {
    const authors = normalizeAuthors(group.authors);
    lines.push(`## ${group.bookTitle}${authors ? ` — ${authors}` : ""}`, "");

    const byType = { highlight: [], note: [], bookmark: [] };
    for (const item of group.items) {
      const bucket = byType[item.type];
      if (bucket) bucket.push(item);
    }

    if (byType.highlight.length) {
      lines.push("### Highlights", "");
      for (const item of byType.highlight) {
        const text = String(item.text || "").trim();
        const body = text || "_(no text)_";
        for (const line of body.split(/\r?\n/)) lines.push(`> ${line}`);
        const note = String(item.note || "").trim();
        if (note) lines.push("", `**Note:** ${note}`);
        const meta = metaLine(item);
        if (meta) lines.push("", `_${meta}_`);
        lines.push("");
      }
    }

    if (byType.note.length) {
      lines.push("### Notes", "");
      for (const item of byType.note) {
        const text = String(item.text || item.note || "").trim();
        lines.push(`- ${text || "_(empty note)_"}`);
        const meta = metaLine(item);
        if (meta) lines.push(`  _${meta}_`);
      }
      lines.push("");
    }

    if (byType.bookmark.length) {
      lines.push("### Bookmarks", "");
      for (const item of byType.bookmark) {
        const label = String(item.text || locationLabel(item) || "Bookmark").trim();
        const meta = metaLine(item);
        lines.push(`- ${label}${meta ? ` — _${meta}_` : ""}`);
      }
      lines.push("");
    }
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

/** Trigger a Blob download of the given Markdown text. */
function downloadMarkdown(markdown, date = new Date()) {
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `notebook-${todayStamp(date)}.md`;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Give the browser a moment to start the download before revoking.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ------------------------------------------------------------------------- */
/* Main entry                                                                */
/* ------------------------------------------------------------------------- */

/**
 * Render the notebook into a container.
 *
 * @param {HTMLElement} container usually the shell outlet
 * @returns {{ destroy: () => void }}
 */
export function renderNotebook(container) {
  let query = "";
  let type = "";
  let bookId = "";
  let items = [];
  let nextCursor = null;
  let loading = false;
  let requestToken = 0;
  let currentAbort = null;
  let exporting = false;

  /** Every book we have seen, so the dropdown stays stable across filters. */
  const knownBooks = new Map();

  container.innerHTML = `
    <div class="library-page notebook-page">
      <div class="library-page-header">
        <div class="page-header-main">
          <div class="page-breadcrumb">Library</div>
          <h1 class="page-title">
            <span>Notebook</span>
            <span class="page-count" data-count></span>
          </h1>
          <div class="page-subtitle">Every highlight, note and bookmark across your books.</div>
        </div>
        <div class="page-actions">
          <button type="button" class="btn btn--primary" data-export>
            ${icon("download", 16)}<span>Export Markdown</span>
          </button>
        </div>
      </div>

      <div class="controls-toolbar notebook-toolbar">
        <div class="toolbar-search">
          ${icon("search", 15)}
          <input class="input" type="search" data-search aria-label="Search annotations"
            placeholder="Search text or notes…" autocomplete="off">
        </div>

        <div class="notebook-type-chips" role="group" aria-label="Filter by type">
          ${TYPE_FILTERS.map(
            (chip) => `
            <button type="button" class="chip" data-type="${chip.value}"
              aria-pressed="${chip.value === "" ? "true" : "false"}">${chip.label}</button>`,
          ).join("")}
        </div>

        <div class="notebook-book-filter">
          <select class="select" data-book-filter aria-label="Filter by book"></select>
        </div>
      </div>

      <div class="notebook-list" data-list></div>

      <div class="load-more-row" data-load-more hidden>
        <button type="button" class="btn btn--secondary" data-load-more-btn>Load more</button>
      </div>
    </div>`;

  const countEl = container.querySelector("[data-count]");
  const searchInput = container.querySelector("[data-search]");
  const typeChips = Array.from(container.querySelectorAll("[data-type]"));
  const bookFilter = container.querySelector("[data-book-filter]");
  const listEl = container.querySelector("[data-list]");
  const loadMoreRow = container.querySelector("[data-load-more]");
  const loadMoreButton = container.querySelector("[data-load-more-btn]");
  const exportButton = container.querySelector("[data-export]");

  /* ---- Rendering -------------------------------------------------------- */

  function rememberBooks(batch) {
    for (const item of batch) {
      if (!item.bookId) continue;
      const existing = knownBooks.get(item.bookId);
      if (existing) {
        if (!existing.bookTitle && item.bookTitle) existing.bookTitle = item.bookTitle;
        if (!existing.authors && item.authors) existing.authors = item.authors;
      } else {
        knownBooks.set(item.bookId, {
          id: item.bookId,
          bookTitle: item.bookTitle || "Untitled",
          authors: item.authors,
        });
      }
    }
  }

  function renderBookFilter() {
    const current = bookId;
    const options = [`<option value="">All books</option>`];
    const sorted = Array.from(knownBooks.values()).sort((a, b) =>
      a.bookTitle.localeCompare(b.bookTitle, undefined, { sensitivity: "base" }),
    );
    for (const book of sorted) {
      options.push(
        `<option value="${escapeHtml(book.id)}">${escapeHtml(book.bookTitle)}</option>`,
      );
    }
    bookFilter.innerHTML = options.join("");
    bookFilter.value = current;
    // If the selected book is no longer present, fall back to "all".
    if (bookFilter.value !== current && current) {
      bookFilter.value = "";
      bookId = "";
    }
  }

  function entryMarkup(item) {
    const typeMeta = TYPE_META[item.type] || { icon: "info", label: item.type || "Entry" };
    const swatch = item.type === "highlight" ? safeColor(item.color) : "";
    const text = String(item.text || "").trim();
    const note = String(item.note || "").trim();
    const meta = metaLine(item);
    const href = jumpHref(item);

    return `
      <article class="notebook-entry notebook-entry--${escapeHtml(item.type || "note")}">
        <div class="notebook-entry-icon">
          ${swatch ? `<span class="notebook-swatch" style="background-color:${swatch}" aria-hidden="true"></span>` : ""}
          <span class="notebook-type-icon" title="${escapeHtml(typeMeta.label)}">${icon(typeMeta.icon, 15)}</span>
        </div>
        <div class="notebook-entry-body">
          ${
            text
              ? `<blockquote class="notebook-quote">${escapeHtml(text)}</blockquote>`
              : ""
          }
          ${note ? `<div class="notebook-note"><span class="notebook-note-label">Note</span> ${escapeHtml(note)}</div>` : ""}
          <div class="notebook-entry-meta">
            <span class="notebook-type-label">${escapeHtml(typeMeta.label)}</span>
            ${meta ? `<span class="notebook-meta-sep">·</span><span>${escapeHtml(meta)}</span>` : ""}
          </div>
        </div>
        <a class="btn btn--ghost btn--sm notebook-jump" href="${escapeHtml(href)}"
          title="Open in reader">${icon("bookOpen", 14)}<span>Jump to reader</span></a>
      </article>`;
  }

  function renderList() {
    if (!items.length) {
      listEl.innerHTML = `
        <div class="empty-state">
          <span class="empty-state-icon">${icon("bookmark", 40)}</span>
          <div class="empty-state-title">No annotations yet</div>
          <div class="empty-state-desc">
            Highlights, notes and bookmarks you make while reading will collect here.
          </div>
        </div>`;
      return;
    }

    const groups = groupByBook(items);
    listEl.innerHTML = groups
      .map((group) => {
        const authors = normalizeAuthors(group.authors);
        return `
          <section class="notebook-group">
            <header class="notebook-group-head">
              <div class="notebook-group-title">${escapeHtml(group.bookTitle)}</div>
              ${authors ? `<div class="notebook-group-author">${escapeHtml(authors)}</div>` : ""}
              <span class="notebook-group-count">${group.items.length}</span>
            </header>
            <div class="notebook-group-entries">
              ${group.items.map(entryMarkup).join("")}
            </div>
          </section>`;
      })
      .join("");
  }

  function updateCount() {
    if (!countEl) return;
    const suffix = nextCursor ? "+" : "";
    countEl.textContent = `${items.length}${suffix}`;
  }

  function updateLoadMore() {
    if (!loadMoreRow) return;
    loadMoreRow.hidden = !nextCursor;
  }

  function renderError(message) {
    listEl.innerHTML = `
      <div class="error-state">
        <div class="error-state-title">Couldn't load your notebook</div>
        <div class="error-state-desc">${escapeHtml(message || "Please try again.")}</div>
        <button type="button" class="btn btn--secondary btn--sm" data-retry>Retry</button>
      </div>`;
    listEl.querySelector("[data-retry]")?.addEventListener("click", () => load({ reset: true }));
  }

  function showSkeletons() {
    listEl.innerHTML = `
      <div class="notebook-skeleton">
        ${Array.from({ length: 4 })
          .map(
            () => `
          <div class="notebook-skeleton-row">
            <span class="skeleton-line skeleton-line--short"></span>
            <span class="skeleton-line"></span>
            <span class="skeleton-line skeleton-line--medium"></span>
          </div>`,
          )
          .join("")}
      </div>`;
  }

  /* ---- Data loading ----------------------------------------------------- */

  async function load({ reset = false } = {}) {
    if (loading && !reset) return;
    if (!reset && !nextCursor) return;

    const token = (requestToken += 1);
    currentAbort?.abort();
    const controller = new AbortController();
    currentAbort = controller;
    loading = true;

    if (reset) {
      items = [];
      nextCursor = null;
      updateCount();
      updateLoadMore();
      showSkeletons();
    } else if (loadMoreButton) {
      loadMoreButton.disabled = true;
      loadMoreButton.textContent = "Loading…";
    }

    try {
      const response = await notebookApi.list(
        {
          q: query || undefined,
          type: type || undefined,
          bookId: bookId || undefined,
          limit: PAGE_SIZE,
          cursor: reset ? undefined : nextCursor || undefined,
        },
        { signal: controller.signal },
      );
      if (token !== requestToken) return;

      const batch = Array.isArray(response.data) ? response.data : [];
      items = reset ? batch : items.concat(batch);
      nextCursor = response.meta?.nextCursor || null;

      rememberBooks(batch);
      renderBookFilter();
      renderList();
      updateCount();
      updateLoadMore();
    } catch (error) {
      if (error?.name === "AbortError") return;
      if (token !== requestToken) return;
      if (reset) renderError(error.message);
      else toast(error.message || "Unable to load more annotations.", "error");
    } finally {
      if (token === requestToken) {
        loading = false;
        if (loadMoreButton) {
          loadMoreButton.disabled = false;
          loadMoreButton.textContent = "Load more";
        }
      }
    }
  }

  /* ---- Filters ---------------------------------------------------------- */

  function setType(nextType) {
    type = nextType;
    for (const chip of typeChips) {
      chip.setAttribute("aria-pressed", chip.dataset.type === type ? "true" : "false");
    }
    load({ reset: true });
  }

  const onSearch = debounce(() => {
    query = searchInput.value.trim();
    load({ reset: true });
  }, 280);

  /* ---- Markdown export -------------------------------------------------- */

  /** Fetch every page matching the current filters (bounded). */
  async function fetchAllForExport() {
    const collected = [];
    let cursor = null;
    for (let page = 0; page < EXPORT_MAX_PAGES; page += 1) {
      const response = await notebookApi.list({
        q: query || undefined,
        type: type || undefined,
        bookId: bookId || undefined,
        limit: EXPORT_PAGE_SIZE,
        cursor: cursor || undefined,
      });
      const batch = Array.isArray(response.data) ? response.data : [];
      collected.push(...batch);
      cursor = response.meta?.nextCursor || null;
      if (!cursor || batch.length === 0) break;
    }
    return collected;
  }

  async function exportMarkdown() {
    if (exporting) return;
    exporting = true;
    const previous = exportButton.innerHTML;
    exportButton.disabled = true;
    exportButton.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>Exporting…</span>`;
    try {
      const all = await fetchAllForExport();
      downloadMarkdown(buildMarkdown(all));
      toast(
        `Exported ${all.length} annotation${all.length === 1 ? "" : "s"} to Markdown.`,
        "success",
      );
    } catch (error) {
      toast(error.message || "Unable to build the export.", "error");
    } finally {
      exporting = false;
      exportButton.disabled = false;
      exportButton.innerHTML = previous;
    }
  }

  /* ---- Event wiring ----------------------------------------------------- */

  searchInput.addEventListener("input", onSearch);

  typeChips.forEach((chip) =>
    chip.addEventListener("click", () => setType(chip.dataset.type || "")),
  );

  bookFilter.addEventListener("change", () => {
    bookId = bookFilter.value || "";
    load({ reset: true });
  });

  loadMoreButton?.addEventListener("click", () => load());

  exportButton?.addEventListener("click", exportMarkdown);

  /* ---- Initial paint ---------------------------------------------------- */

  renderBookFilter();
  showSkeletons();
  load({ reset: true });

  /* ---- Cleanup ---------------------------------------------------------- */

  return {
    destroy() {
      currentAbort?.abort();
      requestToken += 1;
    },
  };
}
