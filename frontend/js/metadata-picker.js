/**
 * metadata-picker.js — "Search Metadata" tab and compare/apply workflow.
 *
 * The picker searches the configured metadata providers (Google Books, Open
 * Library, Hardcover), lists the results with provider pills, and shows a
 * two-column Current | Fetched comparison where each field can be transferred,
 * locked or bulk-copied. Applying a proposal writes `lockedFields` and the
 * confirmed values through `/api/metadata/apply`.
 *
 * Three entry points share one core factory:
 *   - mountMetadataPicker(host, …)  embeds the picker (book detail tab)
 *   - openMetadataPicker(bookId)    single-book modal
 *   - openRefreshMetadataFlow(ids)  sequential "Book N / M" batch refresh
 *
 * Cover transfers follow the direct-to-R2 pattern:
 *   /api/metadata/cover → encode → POST /api/uploads/presign → PUT <presigned>
 * and only the resulting `coverUploadId` is sent to the Worker.
 */

import { booksApi, metadataApi, uploadsApi } from "./api.js";
import { icon } from "./icons.js";
import {
  fetchProviderCover,
  metadataFieldsFromResult,
  normalizeIsbn,
  providerLabel,
  proxiedCoverUrl,
} from "./metadata.js";
import { mergeOrder, providerCatalog } from "./metadata-priority.js";
import { escapeHtml, openModal, toast } from "./ui.js";

const MAX_BATCH = 20;

/**
 * Providers accepted by `/api/metadata/apply` (`source.provider`). The new free
 * providers are not in the schema/DB CHECK, so we simply omit `source` for them
 * and rely on the proposal fields instead.
 */
const LEGACY_SOURCES = new Set(["google_books", "open_library", "hardcover", "manual"]);

/** Fields shown in the compare table, in display order. */
const FIELDS = [
  { key: "title", label: "Title" },
  { key: "subtitle", label: "Subtitle" },
  { key: "authors", label: "Authors", kind: "authors" },
  { key: "isbn", label: "ISBN" },
  { key: "publisher", label: "Publisher" },
  { key: "publishedDate", label: "Published" },
  { key: "language", label: "Language" },
  { key: "pageCount", label: "Pages", kind: "number" },
  { key: "series", label: "Series" },
  { key: "seriesIndex", label: "Series index", kind: "number" },
  { key: "description", label: "Description", kind: "long" },
];

const LOCKABLE = new Set(FIELDS.map((field) => field.key));

/* ------------------------------------------------------------------------- */
/* Value helpers                                                             */
/* ------------------------------------------------------------------------- */

function str(value) {
  return String(value ?? "").trim();
}

function strOrNull(value) {
  const trimmed = str(value);
  return trimmed === "" ? null : trimmed;
}

function intOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function floatOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number.parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function currentFromBook(book) {
  return {
    title: book?.title || "",
    subtitle: book?.subtitle || "",
    authors: Array.isArray(book?.authors) ? book.authors.slice() : [],
    isbn: book?.isbn || "",
    publisher: book?.publisher || "",
    description: book?.description || "",
    publishedDate: book?.publishedDate || "",
    language: book?.language || "",
    pageCount: book?.pageCount ?? null,
    series: book?.series || "",
    seriesIndex: book?.seriesIndex ?? null,
  };
}

function cloneValue(key, value) {
  return key === "authors" ? (Array.isArray(value) ? value.slice() : []) : value;
}

function isEmptyValue(key, value) {
  if (key === "authors") return !Array.isArray(value) || value.length === 0;
  return value === null || value === undefined || String(value).trim() === "";
}

function displayValue(key, value) {
  if (key === "authors") {
    return (Array.isArray(value) ? value : []).filter(Boolean).join(", ");
  }
  if (value === null || value === undefined || String(value).trim() === "") return "";
  return String(value);
}

/** Normalize the working copy into the payload the API expects. */
function metadataFromCurrent(current) {
  return {
    title: str(current.title),
    subtitle: strOrNull(current.subtitle),
    authors: (current.authors || []).map((name) => str(name)).filter(Boolean).slice(0, 50),
    isbn: normalizeIsbn(current.isbn) || null,
    publisher: strOrNull(current.publisher),
    description: strOrNull(current.description),
    publishedDate: strOrNull(current.publishedDate),
    language: strOrNull(current.language),
    pageCount: intOrNull(current.pageCount),
    series: strOrNull(current.series),
    seriesIndex: floatOrNull(current.seriesIndex),
  };
}

/* ------------------------------------------------------------------------- */
/* Result ordering / status                                                  */
/* ------------------------------------------------------------------------- */

function providerKey(result) {
  return result?.provider || result?.providerId || "manual";
}

/** Round-robin results by provider priority so all sources are interleaved. */
function interleaveResults(results, orderIds) {
  const buckets = new Map();
  for (const result of results) {
    const key = providerKey(result);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(result);
  }

  const order = [];
  for (const id of orderIds || []) {
    if (buckets.has(id) && !order.includes(id)) order.push(id);
  }
  for (const key of buckets.keys()) {
    if (!order.includes(key)) order.push(key);
  }

  const output = [];
  let row = 0;
  let remaining = true;
  while (remaining) {
    remaining = false;
    for (const key of order) {
      const bucket = buckets.get(key);
      if (bucket && bucket[row]) {
        output.push(bucket[row]);
        remaining = true;
      }
    }
    row += 1;
  }
  return output;
}

/* ------------------------------------------------------------------------- */
/* Cover upload                                                              */
/* ------------------------------------------------------------------------- */

async function uploadCoverToR2(bookId, coverUrl) {
  // 1. Pull the provider image through the SSRF-safe Worker proxy and encode it.
  const blob = await fetchProviderCover(coverUrl);

  // 2. Ask the Worker for a direct-to-R2 upload intent for this book's cover.
  const { data } = await uploadsApi.presign({
    kind: "cover",
    bookId,
    filename: `cover-${Date.now()}.jpg`,
    contentType: blob.type || "image/jpeg",
    size: blob.size,
  });

  // 3. PUT the bytes straight to R2 — never buffered in Worker memory.
  const response = await fetch(data.uploadUrl, {
    method: "PUT",
    headers: data.headers || {},
    body: blob,
  });
  if (!response.ok) throw new Error("Cover upload failed.");

  return data.uploadId;
}

/* ------------------------------------------------------------------------- */
/* Picker factory                                                            */
/* ------------------------------------------------------------------------- */

/**
 * Mount the metadata picker into `host`.
 *
 * @param {HTMLElement} host
 * @param {object} options
 * @param {object} options.book the book record (detail response)
 * @param {string|null} [options.libraryId]
 * @param {boolean} [options.autoSearch] run a search immediately
 * @param {() => void} [options.onSkip] render a "Skip" action (batch flow)
 * @param {(book: object) => void} [options.onApplied]
 * @returns {{element: HTMLElement, destroy: () => void, reload: (book: object) => void}}
 */
export function mountMetadataPicker(host, { book, libraryId = null, autoSearch = false, onSkip, onApplied } = {}) {
  if (!host) throw new Error("mountMetadataPicker requires a host element.");

  const state = {
    book,
    libraryId: libraryId || book?.libraryId || null,
    catalog: [],
    priorityIds: [],
    selectedProviders: new Set(),
    results: [],
    providersStatus: [],
    filterProvider: "all",
    selectedIndex: -1,
    fetched: null,
    current: currentFromBook(book),
    locks: new Set(Array.isArray(book?.lockedFields) ? book.lockedFields : []),
    coverTransfer: false,
    categoriesToTags: true,
    mode: "missing_only",
    forceLockedFields: false,
    busy: false,
    destroyed: false,
  };

  const element = document.createElement("div");
  element.className = "md-picker";
  element.innerHTML = `
    <section class="md-search">
      <div class="md-search-grid">
        <div class="field">
          <label class="field-label" for="md-title">Title</label>
          <input class="input" id="md-title" data-search-title type="text" autocomplete="off"
            placeholder="Book title" value="${escapeHtml(book?.title || "")}">
        </div>
        <div class="field">
          <label class="field-label" for="md-author">Author</label>
          <input class="input" id="md-author" data-search-author type="text" autocomplete="off"
            placeholder="Author" value="${escapeHtml((book?.authors || [])[0] || "")}">
        </div>
        <div class="field">
          <label class="field-label" for="md-isbn">ISBN</label>
          <input class="input" id="md-isbn" data-search-isbn type="text" autocomplete="off"
            inputmode="numeric" placeholder="ISBN" value="${escapeHtml(book?.isbn || "")}">
        </div>
      </div>

      <div class="md-provider-row">
        <span class="md-provider-label">Providers</span>
        <div class="md-provider-options" data-providers>
          <span class="settings-note">Loading providers…</span>
        </div>
      </div>

      <div class="md-search-actions">
        <span class="md-status" data-search-status></span>
        <button type="button" class="btn btn--primary btn--sm" data-search>
          ${icon("search", 14)} Search
        </button>
      </div>
    </section>

    <section class="md-results" data-results hidden></section>
    <section class="md-compare" data-compare hidden></section>
  `;

  const searchTitle = element.querySelector("[data-search-title]");
  const searchAuthor = element.querySelector("[data-search-author]");
  const searchIsbn = element.querySelector("[data-search-isbn]");
  const providersEl = element.querySelector("[data-providers]");
  const searchStatus = element.querySelector("[data-search-status]");
  const searchButton = element.querySelector("[data-search]");
  const resultsEl = element.querySelector("[data-results]");
  const compareEl = element.querySelector("[data-compare]");

  /* ---- Providers -------------------------------------------------------- */

  function renderProviderChecks() {
    if (!state.catalog.length) {
      providersEl.innerHTML = `<span class="settings-note">No providers configured.</span>`;
      return;
    }
    providersEl.innerHTML = state.catalog
      .map(
        (provider) => `
        <label class="checkbox-field md-provider-check">
          <input type="checkbox" data-provider-check="${escapeHtml(provider.id)}"
            ${state.selectedProviders.has(provider.id) ? "checked" : ""}
            ${provider.enabled === false ? "disabled" : ""}>
          <span>${escapeHtml(provider.label || provider.id)}</span>
          ${provider.enabled === false ? `<span class="badge">Off</span>` : ""}
        </label>`,
      )
      .join("");
  }

  /* ---- Results ---------------------------------------------------------- */

  function statusEntries() {
    const raw = state.providersStatus;
    let list = [];
    if (Array.isArray(raw)) {
      list = raw.map((entry) => ({ ...entry, id: entry.provider ?? entry.id }));
    } else if (raw && typeof raw === "object") {
      list = Object.entries(raw).map(([id, entry]) => ({ id, ...(entry || {}) }));
    }

    return list
      .map((entry) => {
        const id = String(entry.id ?? "");
        const label = entry.label || providerLabel(id) || id;
        const count = Number.isFinite(entry.count) ? entry.count : 0;
        let status = entry.status;
        if (!status) {
          status =
            entry.ok === false
              ? entry.error === "timeout"
                ? "timeout"
                : "error"
              : "ok";
        }
        const ok = entry.ok === true || (entry.ok == null && status === "ok");
        return { id, label, count, status, error: entry.error || null, ok };
      })
      .filter((entry) => entry.id);
  }

  /** Merge provider status with real result counts, ordered by provider priority. */
  function providerBuckets() {
    const counts = new Map();
    for (const result of state.results) {
      const key = providerKey(result);
      counts.set(key, (counts.get(key) || 0) + 1);
    }

    const byId = new Map();
    for (const entry of statusEntries()) byId.set(entry.id, entry);
    // A provider that returned results but is missing from the status map still
    // deserves a chip; synthesise an "ok" entry for it.
    for (const key of counts.keys()) {
      if (!byId.has(key)) {
        byId.set(key, {
          id: key,
          label: providerLabel(key),
          count: counts.get(key),
          status: "ok",
          error: null,
          ok: true,
        });
      }
    }

    const rank = (id) => {
      const index = state.priorityIds.indexOf(id);
      return index === -1 ? state.priorityIds.length : index;
    };

    return Array.from(byId.values())
      .map((entry) => ({ ...entry, count: counts.get(entry.id) ?? entry.count }))
      .sort((a, b) => rank(a.id) - rank(b.id));
  }

  /** Short muted note for providers that failed or timed out. */
  function providerStatusNote(entry) {
    const word =
      entry.status === "timeout"
        ? "timed out"
        : entry.status === "not_configured"
          ? "not configured"
          : entry.status === "disabled"
            ? "disabled"
            : "unavailable";
    return `${entry.label} ${word}`;
  }

  /** Swap a broken cover thumbnail for the inline icon placeholder. */
  function bindCoverFallbacks(root) {
    root.querySelectorAll("img[data-cover]").forEach((img) => {
      img.addEventListener("error", () => {
        const holder = img.closest(".md-result-cover");
        if (holder) holder.innerHTML = icon("image", 18);
        img.remove();
      });
    });
  }

  function renderResults() {
    if (!state.results.length) {
      resultsEl.hidden = false;
      resultsEl.innerHTML = `
        <div class="md-empty">
          <span class="empty-state-icon">${icon("search", 22)}</span>
          <div class="settings-note">No metadata matches yet. Adjust the query and search again.</div>
        </div>`;
      return;
    }

    const providers = providerBuckets();
    const failed = providers.filter((entry) => !entry.ok);
    const withCounts = new Set(
      providers.filter((entry) => entry.count > 0).map((entry) => entry.id),
    );

    // Reset a stale filter when the current provider returned no rows this time.
    if (state.filterProvider !== "all" && !withCounts.has(state.filterProvider)) {
      state.filterProvider = "all";
    }

    const total = state.results.length;
    const chips = [
      { id: "all", label: "All", count: total, active: state.filterProvider === "all" },
      ...providers
        .filter((entry) => entry.count > 0)
        .map((entry) => ({
          id: entry.id,
          label: entry.label,
          count: entry.count,
          active: state.filterProvider === entry.id,
        })),
    ];

    const indexed = state.results.map((result, index) => ({ result, index }));
    const visible =
      state.filterProvider === "all"
        ? indexed
        : indexed.filter(({ result }) => providerKey(result) === state.filterProvider);

    const cards = visible
      .map(({ result, index }) => {
        const selected = index === state.selectedIndex;
        const authors = Array.isArray(result.authors) ? result.authors.filter(Boolean) : [];
        const year = String(result.publishedDate || "").slice(0, 4);
        const metaParts = [];
        if (authors.length) metaParts.push(authors.slice(0, 3).join(", "));
        if (result.publisher) metaParts.push(result.publisher);
        if (year) metaParts.push(year);

        const tags = Array.isArray(result.tags)
          ? result.tags
          : Array.isArray(result.categories)
            ? result.categories
            : [];
        const description = str(result.description);
        const label = result.providerLabel || providerLabel(providerKey(result));

        return `
          <li class="md-result-card${selected ? " is-selected" : ""}" data-result="${index}">
            <div class="md-result-main">
              <span class="md-result-cover">
                ${
                  result.coverUrl
                    ? `<img data-cover src="${escapeHtml(proxiedCoverUrl(result.coverUrl))}" alt="" loading="lazy">`
                    : icon("image", 18)
                }
              </span>
              <div class="md-result-info">
                <span class="md-provider-badge">${escapeHtml(label)}</span>
                <span class="md-result-title">${escapeHtml(result.title || "Untitled")}</span>
                <span class="md-result-meta">${escapeHtml(metaParts.join(" · ") || "—")}</span>
                <span class="md-result-isbn">${
                  result.isbn ? `ISBN ${escapeHtml(result.isbn)}` : "ISBN —"
                }${tags.length ? ` · ${tags.length} tag${tags.length === 1 ? "" : "s"}` : ""}</span>
              </div>
              <button type="button" class="btn btn--primary btn--sm md-result-select" data-result="${index}">
                ${icon("check", 13)} Select
              </button>
            </div>
            ${description ? `<p class="md-result-desc">${escapeHtml(description)}</p>` : ""}
          </li>`;
      })
      .join("");

    resultsEl.hidden = false;
    resultsEl.innerHTML = `
      <div class="md-results-head">
        <span class="md-results-count">${total} result${total === 1 ? "" : "s"}</span>
        ${
          failed.length
            ? `<span class="md-provider-note" title="${escapeHtml(
                failed.map(providerStatusNote).join(" · "),
              )}">${escapeHtml(failed.map(providerStatusNote).join(" · "))}</span>`
            : ""
        }
      </div>
      <div class="md-filter-chips" data-chips>
        ${chips
          .map(
            (chip) =>
              `<button type="button" class="md-chip${chip.active ? " is-active" : ""}" data-chip="${escapeHtml(
                chip.id,
              )}">${escapeHtml(chip.label)} <span class="md-chip-count">(${chip.count})</span></button>`,
          )
          .join("")}
      </div>
      ${
        visible.length
          ? `<ul class="md-result-list md-results-scroll">${cards}</ul>`
          : `<div class="md-empty"><div class="settings-note">No results from this provider.</div></div>`
      }`;

    bindCoverFallbacks(resultsEl);
  }

  /* ---- Compare ---------------------------------------------------------- */

  function coverMarkup(src, alt = "") {
    if (!src) return `<span class="md-cover-placeholder">${icon("image", 20)}</span>`;
    return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy">`;
  }

  function renderCompare() {
    if (!state.fetched) {
      compareEl.hidden = true;
      compareEl.innerHTML = "";
      return;
    }

    const fetched = state.fetched;
    const locked = (key) => state.locks.has(key);

    const fieldRows = FIELDS.map((field) => {
      const currentValue = displayValue(field.key, state.current[field.key]);
      const fetchedValue = displayValue(field.key, fetched[field.key]);
      const hasFetched = !isEmptyValue(field.key, fetched[field.key]);
      const isLocked = locked(field.key);
      const long = field.kind === "long";
      return `
        <div class="md-row${isLocked ? " is-locked" : ""}${hasFetched ? "" : " is-empty"}" data-row="${field.key}">
          <button type="button" class="md-lock${isLocked ? " is-locked" : ""}" data-lock="${field.key}"
            aria-pressed="${isLocked}" title="${isLocked ? "Unlock" : "Lock"} ${field.label}">
            ${icon(isLocked ? "lock" : "unlock", 12)}
          </button>
          <div class="md-cell md-cell--current">
            <span class="md-cell-label">${escapeHtml(field.label)}</span>
            <span class="md-cell-value${long ? " md-cell-value--long" : ""}">${escapeHtml(currentValue || "—")}</span>
          </div>
          <button type="button" class="md-transfer" data-transfer="${field.key}"
            ${hasFetched ? "" : "disabled"} title="Copy fetched ${escapeHtml(field.label)}">
            ${icon("arrowLeft", 14)}
          </button>
          <div class="md-cell md-cell--fetched">
            <span class="md-cell-value${long ? " md-cell-value--long" : ""}">${escapeHtml(fetchedValue || "—")}</span>
          </div>
        </div>`;
    }).join("");

    const currentCover = state.coverTransfer && fetched.coverUrl ? proxiedCoverUrl(fetched.coverUrl) : state.book?.coverUrl;
    const fetchedCover = fetched.coverUrl ? proxiedCoverUrl(fetched.coverUrl) : "";

    compareEl.hidden = false;
    compareEl.innerHTML = `
      <div class="md-compare-head">
        <div class="md-compare-title">
          <span>Current</span>
          <span class="md-compare-source">Fetched from ${escapeHtml(providerLabel(providerKey(state.results[state.selectedIndex] || {})))}</span>
        </div>
      </div>

      <div class="md-compare-columns">
        <div class="md-row md-row--cover">
          <span class="md-lock md-lock--ghost" aria-hidden="true"></span>
          <div class="md-cell md-cell--current">
            <span class="md-cell-label">Cover</span>
            <span class="md-cover${state.coverTransfer ? " is-transfer" : ""}">${coverMarkup(currentCover, "Current cover")}</span>
          </div>
          <button type="button" class="md-transfer" data-transfer-cover ${fetchedCover ? "" : "disabled"}
            title="Use fetched cover">${icon("arrowLeft", 14)}</button>
          <div class="md-cell md-cell--fetched">
            <span class="md-cover">${coverMarkup(fetchedCover, "Fetched cover")}</span>
          </div>
        </div>
        ${fieldRows}
      </div>

      <div class="md-options">
        <div class="md-options-row">
          <label class="md-option">
            <span class="md-option-label">Replace mode</span>
            <select class="select select--sm" data-mode>
              <option value="missing_only"${state.mode === "missing_only" ? " selected" : ""}>Only fill empty fields</option>
              <option value="when_provided"${state.mode === "when_provided" ? " selected" : ""}>Use selected values</option>
              <option value="all"${state.mode === "all" ? " selected" : ""}>Replace all fields</option>
            </select>
          </label>
          <label class="checkbox-field">
            <input type="checkbox" data-categories ${state.categoriesToTags ? "checked" : ""}>
            <span>Add categories as tags</span>
          </label>
          <label class="checkbox-field">
            <input type="checkbox" data-force ${state.forceLockedFields ? "checked" : ""}>
            <span>Overwrite locked fields</span>
          </label>
        </div>

        <div class="md-options-row md-options-actions">
          <button type="button" class="btn btn--secondary btn--sm" data-copy-all>
            ${icon("copy", 13)} Copy all
          </button>
          <button type="button" class="btn btn--secondary btn--sm" data-copy-missing>
            ${icon("copy", 13)} Copy missing
          </button>
          <span class="toolbar-spacer"></span>
          ${
            onSkip
              ? `<button type="button" class="btn btn--ghost btn--sm" data-skip>Skip</button>`
              : ""
          }
          <button type="button" class="btn btn--primary btn--sm" data-apply>
            ${icon("check", 14)} Apply metadata
          </button>
        </div>
      </div>`;

    const applyButton = compareEl.querySelector("[data-apply]");
    if (applyButton) applyButton.disabled = state.busy;
  }

  /* ---- Transfers -------------------------------------------------------- */

  function canOverwrite(key) {
    return state.forceLockedFields || !state.locks.has(key);
  }

  function transferField(key) {
    if (!state.fetched || state.busy) return;
    state.current[key] = cloneValue(key, state.fetched[key]);
    renderCompare();
  }

  function copyAll() {
    if (!state.fetched) return;
    for (const field of FIELDS) {
      if (!canOverwrite(field.key)) continue;
      if (isEmptyValue(field.key, state.fetched[field.key])) continue;
      state.current[field.key] = cloneValue(field.key, state.fetched[field.key]);
    }
    if (state.fetched.coverUrl && !state.coverTransfer) state.coverTransfer = true;
    renderCompare();
  }

  function copyMissing() {
    if (!state.fetched) return;
    for (const field of FIELDS) {
      if (!canOverwrite(field.key)) continue;
      if (!isEmptyValue(field.key, state.current[field.key])) continue;
      if (isEmptyValue(field.key, state.fetched[field.key])) continue;
      state.current[field.key] = cloneValue(field.key, state.fetched[field.key]);
    }
    if (!state.book?.coverUrl && state.fetched.coverUrl) state.coverTransfer = true;
    renderCompare();
  }

  /* ---- Search ----------------------------------------------------------- */

  async function runSearch() {
    if (state.busy) return;
    const title = str(searchTitle.value);
    const author = str(searchAuthor.value);
    const isbn = str(searchIsbn.value);

    if (!title && !author && !isbn) {
      toast("Enter a title, author or ISBN to search.", "info");
      searchTitle.focus();
      return;
    }

    state.busy = true;
    searchButton.disabled = true;
    const previous = searchButton.innerHTML;
    searchButton.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>Searching…</span>`;
    searchStatus.textContent = "Querying providers…";

    const providers = Array.from(state.selectedProviders);

    try {
      const shared = {
        providers: providers.length ? providers : undefined,
        libraryId: state.libraryId || undefined,
      };
      let payload;
      if (isbn && !title && !author) {
        const { data } = await metadataApi.isbn(isbn, shared);
        payload = { results: data.results || [], providers: data.providers || {} };
      } else {
        // Any single field is enough to search. Blank/whitespace inputs are
        // mapped to `undefined` so they are omitted from the query string
        // entirely rather than serialized as empty parameters.
        const query = {
          title: title || undefined,
          author: author || undefined,
          isbn: isbn || undefined,
          ...shared,
          limit: 24,
        };
        const { data } = await metadataApi.search(query);
        payload = { results: data.results || [], providers: data.providers || {} };
      }

      state.results = interleaveResults(payload.results, state.priorityIds);
      state.providersStatus = payload.providers;
      state.filterProvider = "all";
      state.selectedIndex = state.results.length ? 0 : -1;
      state.fetched = state.selectedIndex >= 0 ? metadataFieldsFromResult(state.results[0]) : null;
      state.coverTransfer = false;

      searchStatus.textContent = state.results.length
        ? `${state.results.length} result${state.results.length === 1 ? "" : "s"}`
        : "No matches.";
      renderResults();
      if (state.selectedIndex >= 0) {
        renderCompare();
      } else {
        compareEl.hidden = true;
      }
    } catch (error) {
      searchStatus.textContent = error.message || "Search failed.";
      toast(error.message || "Unable to search metadata.", "error");
      resultsEl.hidden = false;
      resultsEl.innerHTML = `<div class="md-empty"><div class="settings-note">${escapeHtml(
        error.message || "Unable to search metadata.",
      )}</div></div>`;
    } finally {
      state.busy = false;
      searchButton.disabled = false;
      searchButton.innerHTML = previous;
    }
  }

  /* ---- Apply ------------------------------------------------------------ */

  function applyPayloadResult() {
    return state.results[state.selectedIndex] || null;
  }

  async function applySelection() {
    if (state.busy) return;
    const result = applyPayloadResult();
    if (!result) {
      toast("Choose a metadata result first.", "info");
      return;
    }

    state.busy = true;
    const applyButton = compareEl.querySelector("[data-apply]");
    if (applyButton) applyButton.disabled = true;

    try {
      // Persist locks first so the Worker protects them even if apply fails.
      await booksApi.update(state.book.id, { lockedFields: Array.from(state.locks) });

      let coverUploadId;
      if (state.coverTransfer && state.fetched?.coverUrl) {
        coverUploadId = await uploadCoverToR2(state.book.id, state.fetched.coverUrl);
      }

      const payload = {
        bookId: state.book.id,
        proposal: result,
        mode: state.mode,
        metadata: metadataFromCurrent(state.current),
      };
      // The "overwrite locked fields" control is a boolean in the UI, but the
      // API expects the concrete list of locked field names to force. When the
      // toggle is off we omit the key entirely instead of sending `false`.
      if (state.forceLockedFields) {
        payload.forceLockedFields = Array.from(state.locks);
      }
      // Only the legacy providers are accepted by the apply schema / DB CHECK;
      // omit `source` for the new free providers and rely on the proposal.
      if (LEGACY_SOURCES.has(result.provider)) {
        payload.source = { provider: result.provider, id: result.providerId ?? null };
      }
      if (coverUploadId) payload.coverUploadId = coverUploadId;

      const { data } = await metadataApi.apply(payload);

      if (state.categoriesToTags) {
        const categories = (result.categories || []).map((tag) => String(tag).trim()).filter(Boolean);
        if (categories.length) {
          const existing = (state.book?.tags || []).map((tag) => tag.name || tag);
          const merged = Array.from(new Set([...existing, ...categories])).slice(0, 50);
          await booksApi.setTags(state.book.id, merged);
        }
      }

      toast("Metadata applied.", "success");
      state.book = data || { ...state.book, ...metadataFromCurrent(state.current) };
      state.locks = new Set(Array.isArray(state.book.lockedFields) ? state.book.lockedFields : Array.from(state.locks));

      onApplied?.(state.book);
    } catch (error) {
      toast(error.message || "Unable to apply metadata.", "error");
      if (applyButton) applyButton.disabled = false;
    } finally {
      state.busy = false;
    }
  }

  /* ---- Selection -------------------------------------------------------- */

  /**
   * Copy a candidate's non-empty fields into the working copy. Null/blank values
   * are skipped so an incomplete candidate (e.g. Crossref without a cover) never
   * erases data already on the book.
   */
  function mergeSelectedIntoCurrent() {
    if (!state.fetched) return;
    for (const field of FIELDS) {
      if (!canOverwrite(field.key)) continue;
      if (isEmptyValue(field.key, state.fetched[field.key])) continue;
      state.current[field.key] = cloneValue(field.key, state.fetched[field.key]);
    }
    // Only offer a cover transfer when the book has none; a candidate without a
    // cover leaves the existing cover untouched.
    state.coverTransfer = !state.book?.coverUrl && Boolean(state.fetched.coverUrl);
  }

  function selectCandidate(index) {
    if (!state.results[index]) return;
    state.selectedIndex = index;
    state.fetched = metadataFieldsFromResult(state.results[index]);
    mergeSelectedIntoCurrent();
    renderResults();
    renderCompare();
    compareEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  /* ---- Events ----------------------------------------------------------- */

  searchButton.addEventListener("click", () => runSearch());
  for (const input of [searchTitle, searchAuthor, searchIsbn]) {
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        runSearch();
      }
    });
  }

  providersEl.addEventListener("change", (event) => {
    const checkbox = event.target.closest("[data-provider-check]");
    if (!checkbox) return;
    if (checkbox.checked) state.selectedProviders.add(checkbox.dataset.providerCheck);
    else state.selectedProviders.delete(checkbox.dataset.providerCheck);
  });

  resultsEl.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-chip]");
    if (chip) {
      state.filterProvider = chip.dataset.chip || "all";
      renderResults();
      return;
    }
    const button = event.target.closest("[data-result]");
    if (!button) return;
    const index = Number(button.dataset.result);
    if (!Number.isInteger(index)) return;
    selectCandidate(index);
  });

  compareEl.addEventListener("click", (event) => {
    const lock = event.target.closest("[data-lock]");
    if (lock) {
      const key = lock.dataset.lock;
      if (!LOCKABLE.has(key)) return;
      if (state.locks.has(key)) state.locks.delete(key);
      else state.locks.add(key);
      renderCompare();
      return;
    }

    const transfer = event.target.closest("[data-transfer]");
    if (transfer) {
      transferField(transfer.dataset.transfer);
      return;
    }

    if (event.target.closest("[data-transfer-cover]")) {
      state.coverTransfer = !state.coverTransfer;
      renderCompare();
      return;
    }

    if (event.target.closest("[data-copy-all]")) {
      copyAll();
      return;
    }
    if (event.target.closest("[data-copy-missing]")) {
      copyMissing();
      return;
    }
    if (event.target.closest("[data-apply]")) {
      applySelection();
      return;
    }
    if (event.target.closest("[data-skip]")) {
      onSkip?.();
    }
  });

  compareEl.addEventListener("change", (event) => {
    const target = event.target;
    if (target.matches("[data-mode]")) {
      state.mode = target.value;
      return;
    }
    if (target.matches("[data-categories]")) {
      state.categoriesToTags = target.checked;
      return;
    }
    if (target.matches("[data-force]")) {
      state.forceLockedFields = target.checked;
      return;
    }
  });

  /* ---- Boot ------------------------------------------------------------- */

  Promise.all([
    providerCatalog(),
    metadataApi.getPriority(state.libraryId || undefined).catch(() => ({ data: {} })),
  ])
    .then(([catalog, { data }]) => {
      if (state.destroyed) return;
      const order = data?.providerIds || data?.globalProviderIds || [];
      state.catalog = mergeOrder(order, catalog);
      state.priorityIds = state.catalog.map((provider) => provider.id);
      state.selectedProviders = new Set(
        state.catalog.filter((provider) => provider.enabled !== false).map((provider) => provider.id),
      );
      renderProviderChecks();
      if (autoSearch) runSearch();
    })
    .catch(() => {
      if (state.destroyed) return;
      providersEl.innerHTML = `<span class="settings-note">Providers unavailable.</span>`;
    });

  host.appendChild(element);

  return {
    element,
    destroy() {
      state.destroyed = true;
      element.remove();
    },
    reload(nextBook) {
      state.book = nextBook;
      state.current = currentFromBook(nextBook);
      state.locks = new Set(Array.isArray(nextBook?.lockedFields) ? nextBook.lockedFields : []);
      searchTitle.value = nextBook?.title || "";
      searchAuthor.value = (nextBook?.authors || [])[0] || "";
      searchIsbn.value = nextBook?.isbn || "";
      if (state.fetched) renderCompare();
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Single-book modal                                                         */
/* ------------------------------------------------------------------------- */

/**
 * Open the metadata picker for one book in a modal.
 *
 * @param {string} bookId
 * @param {object} [options]
 * @param {() => void} [options.onChanged]
 * @param {string} [options.libraryId]
 */
export async function openMetadataPicker(bookId, { onChanged, libraryId } = {}) {
  let book;
  try {
    ({ data: book } = await booksApi.detail(bookId));
  } catch (error) {
    toast(error.message || "Unable to load this book.", "error");
    return;
  }

  const content = document.createElement("div");
  let picker = null;

  const dialog = openModal({
    title: `Search metadata — ${book.title || "Untitled"}`,
    size: "wide",
    content,
    onClose: () => picker?.destroy(),
  });

  picker = mountMetadataPicker(content, {
    book,
    libraryId: libraryId || book.libraryId,
    autoSearch: true,
    onApplied: () => {
      onChanged?.();
      dialog.close();
    },
  });
}

/* ------------------------------------------------------------------------- */
/* Batch refresh flow                                                        */
/* ------------------------------------------------------------------------- */

/**
 * Sequentially refresh metadata for up to 20 books, showing "Book N / M" and
 * one compare view at a time. Applying (or skipping) advances to the next book.
 *
 * @param {string[]} bookIds
 * @param {object} [options]
 * @param {() => void} [options.onChanged] called after each applied book
 * @param {string} [options.libraryId]
 */
export function openRefreshMetadataFlow(bookIds, { onChanged, libraryId = null } = {}) {
  const ids = Array.from(new Set(bookIds || [])).slice(0, MAX_BATCH);
  if (!ids.length) {
    toast("Select at least one book to refresh.", "info");
    return;
  }

  const content = document.createElement("div");
  content.className = "md-flow";
  content.innerHTML = `
    <div class="md-flow-head">
      <span class="md-flow-progress" data-flow-progress></span>
      <span class="md-flow-title" data-flow-title></span>
    </div>
    <div class="md-flow-body" data-flow-body></div>`;

  const progressEl = content.querySelector("[data-flow-progress]");
  const titleEl = content.querySelector("[data-flow-title]");
  const bodyEl = content.querySelector("[data-flow-body]");

  let index = 0;
  let applied = 0;
  let picker = null;
  let closed = false;

  const dialog = openModal({
    title: "Refresh metadata",
    size: "wide",
    content,
    onClose: () => {
      closed = true;
      picker?.destroy();
    },
  });

  function advance() {
    index += 1;
    if (index >= ids.length) {
      const skipped = ids.length - applied;
      toast(
        applied
          ? `Metadata refreshed for ${applied} book${applied === 1 ? "" : "s"}${
              skipped ? `, ${skipped} skipped` : ""
            }.`
          : "No books were updated.",
        applied ? "success" : "info",
      );
      dialog.close();
      return;
    }
    loadStep();
  }

  async function loadStep() {
    if (closed) return;
    picker?.destroy();
    picker = null;
    bodyEl.innerHTML = `<div class="md-flow-loading"><span class="spinner" aria-hidden="true"></span></div>`;
    progressEl.textContent = `Book ${index + 1} / ${ids.length}`;
    titleEl.textContent = "";

    let book;
    try {
      ({ data: book } = await booksApi.detail(ids[index]));
    } catch (error) {
      toast(error.message || "Unable to load a book in the batch.", "error");
      advance();
      return;
    }

    if (closed) return;
    titleEl.textContent = book.title || "Untitled";
    bodyEl.innerHTML = "";
    picker = mountMetadataPicker(bodyEl, {
      book,
      libraryId: libraryId || book.libraryId,
      autoSearch: true,
      onSkip: () => advance(),
      onApplied: () => {
        applied += 1;
        onChanged?.();
        advance();
      },
    });
  }

  loadStep();
}
