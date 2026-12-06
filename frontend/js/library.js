/**
 * library.js — the main browse view.
 *
 * Grid/table modes, debounced search, sort, format/tag/shelf filters, active
 * filter chips, skeleton loading, multi-select and infinite/“load more”
 * pagination. Shelf routes reuse the same view against `/shelves/:id/books`.
 *
 * Slice 3B hooks: Upload and Bulk ZIP buttons dispatch `slice3b:upload` /
 * `slice3b:bulk-download`; per-book Share dispatches `slice3b:share`.
 */

import { booksApi, shelvesApi } from "./api.js";
import { openBookDetail } from "./book-detail.js";
import { icon } from "./icons.js";
import { openMagicShelfById } from "./magic-shelves.js";
import { openMetadataPicker, openRefreshMetadataFlow } from "./metadata-picker.js";
import { promptAddToShelf, refreshShelves } from "./shelves.js";
import { on, state } from "./store.js";
import {
  confirmDialog,
  coverFallbackHtml,
  debounce,
  downloadBook,
  escapeHtml,
  formatBytes,
  formatDate,
  gradientFor,
  openCardMenu,
  requestSlice3b,
  toast,
} from "./ui.js";

const VIEW_KEY = "cloud-library:view";
const PER_PAGE = 40;

const SORT_OPTIONS = [
  { value: "added", label: "Recently added" },
  { value: "title", label: "Title" },
  { value: "author", label: "Author" },
  { value: "last_read", label: "Last read" },
  { value: "file_size", label: "File size" },
];

let activeCleanup = null;

function storedView() {
  const value = localStorage.getItem(VIEW_KEY);
  return value === "table" ? "table" : "grid";
}

function sortOptionsHtml(selected) {
  return SORT_OPTIONS.map(
    (option) =>
      `<option value="${option.value}"${option.value === selected ? " selected" : ""}>${option.label}</option>`,
  ).join("");
}

function chip(label, key) {
  return `<span class="chip chip--primary">${escapeHtml(label)}<button type="button" class="chip-remove"
      data-remove-filter="${escapeHtml(key)}" aria-label="Remove filter">${icon("x", 11)}</button></span>`;
}

/* ------------------------------------------------------------------------- */
/* Main entry                                                                */
/* ------------------------------------------------------------------------- */

/**
 * Render the library into a container.
 *
 * @param {HTMLElement} container usually the shell outlet (`.app-page`)
 * @param {object} [options]
 * @param {string} [options.shelfId] when set, browse a shelf instead of all books
 * @param {string} [options.libraryId] when set, browse one library (and its children)
 * @param {string} [options.magicShelfId] when set, browse a saved magic-shelf filter
 */
export function renderLibrary(
  container,
  { shelfId = "", libraryId = "", magicShelfId = "" } = {},
) {
  if (activeCleanup) {
    try {
      activeCleanup();
    } catch {
      // ignore
    }
    activeCleanup = null;
  }

  const routeShelfId = shelfId || "";
  const viewingShelf = Boolean(routeShelfId);
  let shelf = viewingShelf ? (state.shelves || []).find((item) => item.id === routeShelfId) : null;

  const routeLibraryId = libraryId || "";
  const viewingLibrary = Boolean(routeLibraryId);
  const activeLibrary = viewingLibrary
    ? (state.libraries || []).find((item) => item.id === routeLibraryId) || null
    : null;
  const parentLibrary =
    activeLibrary?.parentId
      ? (state.libraries || []).find((item) => item.id === activeLibrary.parentId) || null
      : null;

  const routeMagicShelfId = magicShelfId || "";
  const viewingMagic = Boolean(routeMagicShelfId);
  let magicShelf = viewingMagic
    ? (state.magicShelves || []).find((item) => item.id === routeMagicShelfId) || null
    : null;

  let view = storedView();
  state.libraryView = view;

  const filters = { formats: new Set(), tag: "", shelfFilter: "" };
  let query = "";
  let sort = "added";
  let order = "desc";
  let page = 1;
  let total = 0;
  let books = [];
  let bookById = new Map();
  let hasMore = false;
  let loading = false;
  let requestToken = 0;
  let currentAbort = null;
  let observer = null;
  let selectionMode = false;
  const selected = new Set();

  const title =
    shelf?.name ||
    activeLibrary?.name ||
    magicShelf?.name ||
    (viewingShelf ? "Shelf" : viewingMagic ? "Magic Shelf" : "Library");
  const subtitle =
    shelf?.description ||
    activeLibrary?.description ||
    (viewingMagic
      ? "Books matching this saved filter."
      : viewingShelf
        ? "Books in this shelf."
        : "Browse your collection.");
  // Sub-library routes show their parent library in the breadcrumb.
  const breadcrumb = viewingShelf
    ? "Shelves"
    : viewingMagic
      ? "Magic Shelves"
      : parentLibrary?.name || "Libraries";

  /* ---- Shell markup ----------------------------------------------------- */

  container.innerHTML = `
    <div class="library-page">
      <div class="library-page-header">
        <div class="page-header-main">
          <div class="page-breadcrumb">${escapeHtml(breadcrumb)}</div>
          <h1 class="page-title">
            <span data-title-text>${escapeHtml(title)}</span>
            <span class="page-count" data-count></span>
          </h1>
          <div class="page-subtitle" data-subtitle>${escapeHtml(subtitle)}</div>
        </div>
        <div class="page-actions">
          ${
            viewingMagic
              ? `<button type="button" class="btn btn--secondary" data-edit-rules>
                   ${icon("pencil", 16)}<span>Edit rules</span>
                 </button>`
              : ""
          }
          <button type="button" class="btn btn--secondary" data-select-toggle aria-pressed="false">
            ${icon("check", 16)}<span>Select</span>
          </button>
        </div>
      </div>

      <div class="controls-toolbar">
        <div class="toolbar-search">
          ${icon("search", 15)}
          <input class="input" type="search" data-search aria-label="Search books"
            placeholder="Search title, author or ISBN…" autocomplete="off">
        </div>

        <div class="toolbar-sort">
          <select class="select" data-sort aria-label="Sort books">${sortOptionsHtml(sort)}</select>
          <button type="button" class="icon-button toolbar-order" data-order aria-label="Toggle sort direction"
            title="Toggle sort direction">${icon("arrowDown", 16)}</button>
        </div>

        ${
          viewingShelf
            ? ""
            : `<div class="toolbar-divider"></div>
               <div class="filter-anchor" style="position:relative">
                 <button type="button" class="btn btn--secondary toolbar-filters" data-filters
                   aria-expanded="false" aria-haspopup="true">
                   ${icon("filter", 16)}<span>Filters</span>
                   <span class="filter-badge" data-filter-count hidden></span>
                 </button>
                 <div class="filter-popover" data-filter-popover hidden>
                   <div class="filter-group">
                     <div class="filter-group-title">Format</div>
                     <div class="filter-options" data-format-options>
                       ${["epub", "pdf", "cbz"]
                         .map(
                           (format) =>
                             `<button type="button" class="filter-option" data-format="${format}"
                               aria-pressed="false">${format.toUpperCase()}</button>`,
                         )
                         .join("")}
                     </div>
                   </div>
                   <div class="filter-group">
                     <div class="filter-group-title">Tags</div>
                     <div class="tag-picker" data-tag-options></div>
                   </div>
                   <div class="filter-group">
                     <div class="filter-group-title">Shelf</div>
                     <div class="filter-options" data-shelf-options></div>
                   </div>
                   <div class="filter-popover-footer">
                     <button type="button" class="btn btn--ghost btn--sm" data-filters-clear>Clear all</button>
                     <button type="button" class="btn btn--primary btn--sm" data-filters-done>Done</button>
                   </div>
                 </div>
               </div>`
        }

        <div class="toolbar-spacer"></div>

        <div class="toolbar-group">
          <button type="button" class="btn btn--ghost" data-slice3b="upload" title="Upload a book">
            ${icon("upload", 16)}<span>Upload</span>
          </button>
          <button type="button" class="btn btn--ghost" data-slice3b="bulk-download" data-bulk disabled
            title="Download selected as ZIP">
            ${icon("download", 16)}<span>ZIP</span>
          </button>
        </div>

        <div class="toolbar-divider"></div>

        <div class="segmented" role="group" aria-label="View mode">
          <button type="button" data-view="grid" aria-pressed="${view === "grid"}" title="Grid view">
            ${icon("grid", 15)}<span class="visually-hidden">Grid</span>
          </button>
          <button type="button" data-view="table" aria-pressed="${view === "table"}" title="Table view">
            ${icon("list", 15)}<span class="visually-hidden">Table</span>
          </button>
        </div>
      </div>

      <div class="active-filters" data-active-filters></div>

      <div class="selection-bar" data-selection-bar>
        <span class="selection-bar-count" data-selection-count>0 selected</span>
        <button type="button" class="btn btn--sm btn--soft" data-add-to-shelf disabled>
          ${icon("shelves", 14)} Add to shelf
        </button>
        <button type="button" class="btn btn--sm btn--ghost" data-refresh-metadata disabled
          title="Search metadata for up to 20 selected books">
          ${icon("refresh", 14)} Refresh metadata
        </button>
        <button type="button" class="btn btn--sm btn--ghost" data-slice3b="bulk-download" data-zip disabled>
          ${icon("download", 14)} Download ZIP
        </button>
        <button type="button" class="btn btn--sm btn--ghost" data-slice3b="share" data-share disabled>
          ${icon("share", 14)} Share
        </button>
        <span class="toolbar-spacer"></span>
        <button type="button" class="btn btn--sm btn--ghost" data-clear-selection disabled>Clear</button>
      </div>

      <div data-content></div>

      <div class="load-more-row" data-load-more hidden>
        <button type="button" class="btn btn--secondary" data-load-more-btn>Load more</button>
      </div>
      <div class="load-more-sentinel" data-sentinel></div>
    </div>`;

  const pageEl = container.querySelector(".library-page");
  const content = pageEl.querySelector("[data-content]");
  const countEl = pageEl.querySelector("[data-count]");
  const titleTextEl = pageEl.querySelector("[data-title-text]");
  const subtitleEl = pageEl.querySelector("[data-subtitle]");
  const searchInput = pageEl.querySelector("[data-search]");
  const sortSelect = pageEl.querySelector("[data-sort]");
  const orderButton = pageEl.querySelector("[data-order]");
  const filtersButton = pageEl.querySelector("[data-filters]");
  const filterPopover = pageEl.querySelector("[data-filter-popover]");
  const filterCountEl = pageEl.querySelector("[data-filter-count]");
  const activeFiltersEl = pageEl.querySelector("[data-active-filters]");
  const selectionBar = pageEl.querySelector("[data-selection-bar]");
  const selectionCount = pageEl.querySelector("[data-selection-count]");
  const selectToggle = pageEl.querySelector("[data-select-toggle]");
  const loadMoreRow = pageEl.querySelector("[data-load-more]");
  const loadMoreButton = pageEl.querySelector("[data-load-more-btn]");
  const sentinel = pageEl.querySelector("[data-sentinel]");
  const bulkButton = pageEl.querySelector("[data-bulk]");
  const zipButton = pageEl.querySelector("[data-zip]");
  const shareButton = pageEl.querySelector("[data-share]");
  const addToShelfButton = pageEl.querySelector("[data-add-to-shelf]");
  const refreshMetadataButton = pageEl.querySelector("[data-refresh-metadata]");
  const clearSelectionButton = pageEl.querySelector("[data-clear-selection]");
  const editRulesButton = pageEl.querySelector("[data-edit-rules]");

  /* ---- Filter options --------------------------------------------------- */

  function tagOptionsHtml() {
    const tags = state.tags || [];
    if (tags.length === 0) return `<span class="settings-note">No tags yet.</span>`;
    return tags
      .map(
        (tag) =>
          `<button type="button" class="filter-option" data-tag-option="${escapeHtml(tag.name)}"
            aria-pressed="false">${escapeHtml(tag.name)}</button>`,
      )
      .join("");
  }

  function shelfOptionsHtml() {
    const options = [
      `<button type="button" class="filter-option" data-shelf-option="" aria-pressed="${
        filters.shelfFilter === "" ? "true" : "false"
      }">All shelves</button>`,
    ];
    for (const item of state.shelves || []) {
      options.push(
        `<button type="button" class="filter-option" data-shelf-option="${escapeHtml(item.id)}"
          aria-pressed="${filters.shelfFilter === item.id ? "true" : "false"}">${escapeHtml(item.name)}</button>`,
      );
    }
    return options.join("");
  }

  function rebuildFilterOptions() {
    const tagWrap = pageEl.querySelector("[data-tag-options]");
    if (tagWrap) tagWrap.innerHTML = tagOptionsHtml();
    const shelfWrap = pageEl.querySelector("[data-shelf-options]");
    if (shelfWrap) shelfWrap.innerHTML = shelfOptionsHtml();
    syncFilterControls();
  }

  function syncFilterControls() {
    pageEl.querySelectorAll("[data-format]").forEach((button) => {
      const active = filters.formats.has(button.dataset.format);
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
    pageEl.querySelectorAll("[data-tag-option]").forEach((button) => {
      const active = filters.tag === button.dataset.tagOption;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
    pageEl.querySelectorAll("[data-shelf-option]").forEach((button) => {
      const active = filters.shelfFilter === button.dataset.shelfOption;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  /* ---- Active chips / badge -------------------------------------------- */

  function updateFilterBadge() {
    if (!filterCountEl) return;
    const count =
      filters.formats.size + (filters.tag ? 1 : 0) + (filters.shelfFilter ? 1 : 0);
    filterCountEl.textContent = String(count);
    filterCountEl.hidden = count === 0;
  }

  function renderActiveChips() {
    if (!activeFiltersEl) return;
    const parts = [];
    if (query) parts.push(chip(`Search: ${query}`, "q"));
    filters.formats.forEach((format) => parts.push(chip(format.toUpperCase(), `format:${format}`)));
    if (filters.tag) parts.push(chip(`Tag: ${filters.tag}`, "tag"));
    if (filters.shelfFilter) {
      const match = (state.shelves || []).find((item) => item.id === filters.shelfFilter);
      parts.push(chip(`Shelf: ${match?.name || "Selected"}`, "shelf"));
    }
    activeFiltersEl.innerHTML = parts.length
      ? `<span class="active-filters-label">Filters</span>${parts.join("")}`
      : "";
  }

  /* ---- Card / row templates -------------------------------------------- */

  function coverMarkup(book) {
    if (book.coverUrl) {
      return `<img class="book-cover" src="${escapeHtml(book.coverUrl)}" alt="" loading="lazy"
        data-cover-id="${escapeHtml(book.id)}">`;
    }
    return coverFallbackHtml(book);
  }

  function progressMarkup(book) {
    const pct = Number(book.progress?.percentage ?? 0);
    if (!Number.isFinite(pct) || pct <= 0) return "";
    const width = Math.min(100, Math.max(0, pct));
    return `<div class="book-progress"><i style="width:${width}%"></i></div>`;
  }

  function cardHtml(book) {
    const isSelected = selected.has(book.id);
    const seriesLabel = book.series
      ? `${book.series}${book.seriesIndex != null ? ` #${book.seriesIndex}` : ""}`
      : "";
    return `
      <article class="book-card${isSelected ? " is-selected" : ""}${selectionMode ? " is-selecting" : ""}"
        data-book-id="${escapeHtml(book.id)}">
        <div class="book-card-cover-wrap">
          ${coverMarkup(book)}
          <div class="book-cover-badges">
            <span class="book-format-pill">${escapeHtml((book.format || "").toUpperCase())}</span>
            ${seriesLabel ? `<span class="book-series-badge">${escapeHtml(seriesLabel)}</span>` : ""}
          </div>
          ${progressMarkup(book)}
          <div class="book-overlay">
            <a class="book-overlay-action book-overlay-action--read"
              href="reader.html?id=${encodeURIComponent(book.id)}">
              ${icon("bookOpen", 14)} Read
            </a>
            <button type="button" class="book-overlay-action book-overlay-menu" data-menu
              aria-label="More actions for ${escapeHtml(book.title)}">${icon("ellipsis", 15)}</button>
          </div>
          ${
            selectionMode
              ? `<button type="button" class="book-select-check${isSelected ? " is-checked" : ""}"
                  data-select aria-label="Select ${escapeHtml(book.title)}">${icon("check", 12)}</button>`
              : ""
          }
          <a class="book-card-link" href="#" data-open aria-label="Open ${escapeHtml(book.title)}"></a>
        </div>
        <div class="book-meta">
          <div class="book-title">${escapeHtml(book.title || "Untitled")}</div>
          <div class="book-author">${escapeHtml((book.authors || []).join(", ") || "Unknown author")}</div>
          <div class="book-detail-line">${escapeHtml((book.format || "").toUpperCase())} · ${formatBytes(book.fileSize)}</div>
        </div>
      </article>`;
  }

  function tableThumb(book) {
    if (book.coverUrl) {
      return `<img class="cell-thumb" src="${escapeHtml(book.coverUrl)}" alt="" loading="lazy"
        data-cover-id="${escapeHtml(book.id)}">`;
    }
    const gradient = gradientFor(`${book.title || ""}|${(book.authors || []).join(",")}`);
    return `<span class="cell-thumb" aria-hidden="true"
      style="background-image:linear-gradient(150deg, ${gradient.start}, ${gradient.end})"></span>`;
  }

  function tableHtml() {
    const header = `
      <tr>
        ${selectionMode ? '<th scope="col" style="width:36px"></th>' : ""}
        <th scope="col">Title</th>
        <th scope="col" class="col-series">Series</th>
        <th scope="col">Format</th>
        <th scope="col" class="col-size">Size</th>
        <th scope="col" class="col-added">Added</th>
        <th scope="col" style="width:44px"></th>
      </tr>`;

    const rows = books
      .map((book) => {
        const isSelected = selected.has(book.id);
        return `
          <tr class="${isSelected ? "is-selected" : ""}" data-book-id="${escapeHtml(book.id)}">
            ${
              selectionMode
                ? `<td><input type="checkbox" data-row-select aria-label="Select ${escapeHtml(book.title)}"
                    ${isSelected ? "checked" : ""}></td>`
                : ""
            }
            <td>
              <div class="cell-title">
                ${tableThumb(book)}
                <span class="cell-title-text">
                  <strong>${escapeHtml(book.title || "Untitled")}</strong>
                  <span>${escapeHtml((book.authors || []).join(", ") || "Unknown author")}</span>
                </span>
              </div>
            </td>
            <td class="col-series">${escapeHtml(book.series || "—")}</td>
            <td><span class="badge">${escapeHtml((book.format || "").toUpperCase())}</span></td>
            <td class="col-size">${formatBytes(book.fileSize)}</td>
            <td class="col-added">${formatDate(book.createdAt)}</td>
            <td>
              <div class="cell-actions">
                <button type="button" class="icon-button" data-menu
                  aria-label="More actions for ${escapeHtml(book.title)}">${icon("ellipsis", 16)}</button>
              </div>
            </td>
          </tr>`;
      })
      .join("");

    return `<div class="book-table-wrap">
      <table class="book-table">
        <thead>${header}</thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  }

  function bindCoverFallbacks() {
    content.querySelectorAll("img[data-cover-id]").forEach((img) => {
      img.addEventListener("error", () => {
        const book = bookById.get(img.dataset.coverId);
        if (!book) return;
        if (img.classList.contains("cell-thumb")) {
          const gradient = gradientFor(`${book.title || ""}|${(book.authors || []).join(",")}`);
          const thumb = document.createElement("span");
          thumb.className = "cell-thumb";
          thumb.setAttribute("aria-hidden", "true");
          thumb.style.backgroundImage = `linear-gradient(150deg, ${gradient.start}, ${gradient.end})`;
          img.replaceWith(thumb);
          return;
        }
        const holder = document.createElement("div");
        holder.innerHTML = coverFallbackHtml(book);
        const fallback = holder.firstElementChild;
        if (!fallback) return;
        fallback.style.width = "100%";
        fallback.style.height = "100%";
        img.replaceWith(fallback);
      });
    });
  }

  /* ---- States ----------------------------------------------------------- */

  function showSkeletons() {
    if (view === "grid") {
      const cards = Array.from({ length: 12 })
        .map(
          () => `
          <div class="skeleton-card">
            <div class="skeleton-cover"></div>
            <div class="skeleton-line"></div>
            <div class="skeleton-line skeleton-line--short"></div>
          </div>`,
        )
        .join("");
      content.innerHTML = `<div class="book-grid">${cards}</div>`;
    } else {
      const rows = Array.from({ length: 8 })
        .map(() => `<div class="skeleton-row"></div>`)
        .join("");
      content.innerHTML = `<div class="book-table-wrap" style="padding:12px;display:flex;flex-direction:column;gap:8px">${rows}</div>`;
    }
  }

  function renderEmpty() {
    const hasFilters = Boolean(
      query || filters.formats.size || filters.tag || filters.shelfFilter,
    );
    content.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">${icon("library", 26)}</div>
        <div class="empty-state-title">No books found</div>
        <div class="empty-state-desc">
          ${hasFilters ? "Try a different search or clear your filters." : "This library is empty. Upload a book to get started."}
        </div>
        ${
          hasFilters
            ? `<button type="button" class="btn btn--secondary" data-clear-filters>Clear filters</button>`
            : `<button type="button" class="btn btn--primary" data-slice3b="upload">${icon("upload", 16)} Upload a book</button>`
        }
      </div>`;
    content.querySelector("[data-clear-filters]")?.addEventListener("click", clearAllFilters);
  }

  function renderError(message) {
    content.innerHTML = `
      <div class="error-state">
        <div class="empty-state-icon">${icon("alert", 26)}</div>
        <div class="empty-state-title">Couldn’t load books</div>
        <div class="empty-state-desc">${escapeHtml(message || "Please try again.")}</div>
        <button type="button" class="btn btn--secondary" data-retry>${icon("refresh", 16)} Retry</button>
      </div>`;
    content.querySelector("[data-retry]")?.addEventListener("click", () => load({ reset: true }));
  }

  function renderResults() {
    if (books.length === 0) {
      renderEmpty();
    } else {
      content.innerHTML =
        view === "grid" ? `<div class="book-grid">${books.map(cardHtml).join("")}</div>` : tableHtml();
      bindCoverFallbacks();
    }
    updateSelectionUI();
    updateCount();
  }

  function updateCount() {
    if (!countEl) return;
    countEl.textContent = total > 0 ? `${total} ${total === 1 ? "book" : "books"}` : "";
  }

  function updateLoadMore() {
    if (!loadMoreRow) return;
    loadMoreRow.hidden = !hasMore;
    if (loadMoreButton) loadMoreButton.disabled = false;
  }

  /* ---- Selection -------------------------------------------------------- */

  function updateSelectionUI() {
    const count = selected.size;
    if (selectionCount) selectionCount.textContent = `${count} selected`;
    if (selectionBar) selectionBar.classList.toggle("is-visible", selectionMode);
    if (addToShelfButton) addToShelfButton.disabled = count === 0;
    if (refreshMetadataButton) refreshMetadataButton.disabled = count === 0 || count > 20;
    if (zipButton) zipButton.disabled = count === 0;
    if (bulkButton) bulkButton.disabled = count === 0;
    if (shareButton) shareButton.disabled = count !== 1;
    if (clearSelectionButton) clearSelectionButton.disabled = count === 0;
    if (selectToggle) {
      selectToggle.classList.toggle("is-active", selectionMode);
      selectToggle.setAttribute("aria-pressed", selectionMode ? "true" : "false");
      const label = selectToggle.querySelector("span");
      if (label) label.textContent = selectionMode ? "Cancel" : "Select";
    }
  }

  function syncSelectionDom(bookId) {
    const selectedNow = selected.has(bookId);
    pageEl.querySelectorAll(`[data-book-id="${bookId}"]`).forEach((node) => {
      node.classList.toggle("is-selected", selectedNow);
      const check = node.querySelector("[data-select]");
      if (check) check.classList.toggle("is-checked", selectedNow);
      const rowCheck = node.querySelector("[data-row-select]");
      if (rowCheck) rowCheck.checked = selectedNow;
    });
    updateSelectionUI();
  }

  function toggleSelected(bookId) {
    if (selected.has(bookId)) selected.delete(bookId);
    else selected.add(bookId);
    syncSelectionDom(bookId);
  }

  /* ---- Card menu -------------------------------------------------------- */

  async function deleteBook(book) {
    const confirmed = await confirmDialog({
      title: "Delete this book?",
      message: `“${book.title}” and its file will be permanently removed.`,
      confirmLabel: "Delete book",
    });
    if (!confirmed) return;
    try {
      await booksApi.remove(book.id);
      selected.delete(book.id);
      toast("Book deleted.", "success");
      load({ reset: true });
      refreshShelves().catch(() => {});
    } catch (error) {
      toast(error.message || "Unable to delete the book.", "error");
    }
  }

  async function removeFromShelf(book) {
    try {
      await shelvesApi.removeBook(routeShelfId, book.id);
      toast("Removed from shelf.", "success");
      load({ reset: true });
      refreshShelves().catch(() => {});
    } catch (error) {
      toast(error.message || "Unable to remove the book.", "error");
    }
  }

  function openMenu(anchor, book) {
    const items = [
      {
        label: "Read",
        icon: "bookOpen",
        onSelect: () => {
          window.location.href = `reader.html?id=${encodeURIComponent(book.id)}`;
        },
      },
      { label: "Details", icon: "info", onSelect: () => openDetail(book.id) },
      {
        label: "Refresh metadata",
        icon: "refresh",
        onSelect: () =>
          openMetadataPicker(book.id, {
            libraryId: routeLibraryId || undefined,
            onChanged: () => load({ reset: true }),
          }),
      },
      { label: "Download", icon: "download", onSelect: () => downloadBook(book) },
      {
        label: "Share",
        icon: "share",
        onSelect: () => requestSlice3b("share", { source: "card", bookIds: [book.id] }),
      },
      { label: "Add to shelf", icon: "shelves", onSelect: () => promptAddToShelf([book.id]) },
    ];

    if (viewingShelf) {
      items.push({
        label: "Remove from this shelf",
        icon: "x",
        onSelect: () => removeFromShelf(book),
      });
    }

    items.push({ divider: true });
    items.push({
      label: "Delete",
      icon: "trash",
      danger: true,
      onSelect: () => deleteBook(book),
    });

    openCardMenu(anchor, items);
  }

  function openDetail(bookId) {
    openBookDetail(bookId, { onChanged: () => load({ reset: true }) });
  }

  /* ---- Data loading ----------------------------------------------------- */

  function buildQuery(requestedPage) {
    const params = {
      q: query || undefined,
      sort,
      order,
      page: requestedPage,
      per_page: PER_PAGE,
    };
    if (!viewingShelf) {
      if (filters.formats.size) params.format = Array.from(filters.formats);
      if (filters.tag) params.tag = filters.tag;
      if (filters.shelfFilter) params.shelfId = filters.shelfFilter;
    }
    if (viewingLibrary) {
      params.libraryId = routeLibraryId;
      params.includeChildren = true;
    }
    if (viewingMagic) {
      params.magicShelfId = routeMagicShelfId;
    }
    return params;
  }

  async function load({ reset = false } = {}) {
    if (loading && !reset) return;
    if (!reset && !hasMore) return;

    const token = (requestToken += 1);
    currentAbort?.abort();
    const controller = new AbortController();
    currentAbort = controller;
    loading = true;

    const requestedPage = reset ? 1 : page + 1;

    if (reset) {
      page = 1;
      books = [];
      bookById = new Map();
      hasMore = false;
      total = 0;
      updateCount();
      updateLoadMore();
      showSkeletons();
    } else if (loadMoreButton) {
      loadMoreButton.disabled = true;
      loadMoreButton.textContent = "Loading…";
    }

    try {
      const request = viewingShelf
        ? shelvesApi.books(routeShelfId, buildQuery(requestedPage))
        : booksApi.list(buildQuery(requestedPage));
      const response = await request;
      if (token !== requestToken) return;

      const incoming = Array.isArray(response.data) ? response.data : [];
      books = reset ? incoming : books.concat(incoming);
      bookById = new Map(books.map((book) => [book.id, book]));

      const pagination = response.pagination || null;
      page = pagination?.page ?? requestedPage;
      total = pagination?.total ?? books.length;
      hasMore = pagination
        ? Boolean(pagination.hasMore ?? pagination.page < pagination.totalPages)
        : incoming.length >= PER_PAGE;

      renderResults();
      updateLoadMore();
    } catch (error) {
      if (error?.name === "AbortError") return;
      if (token !== requestToken) return;
      if (reset) {
        renderError(error.message);
      } else {
        toast(error.message || "Unable to load more books.", "error");
      }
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

  /* ---- Filter actions --------------------------------------------------- */

  function applyFilters() {
    renderActiveChips();
    updateFilterBadge();
    syncFilterControls();
    load({ reset: true });
  }

  const applyFiltersDebounced = debounce(applyFilters, 180);

  function clearAllFilters() {
    filters.formats.clear();
    filters.tag = "";
    filters.shelfFilter = "";
    query = "";
    if (searchInput) searchInput.value = "";
    renderActiveChips();
    updateFilterBadge();
    syncFilterControls();
    load({ reset: true });
  }

  /* ---- Event wiring ----------------------------------------------------- */

  const onSearch = debounce(() => {
    query = searchInput.value.trim();
    renderActiveChips();
    load({ reset: true });
  }, 280);

  searchInput.addEventListener("input", onSearch);

  sortSelect.addEventListener("change", () => {
    sort = sortSelect.value;
    load({ reset: true });
  });

  orderButton.addEventListener("click", () => {
    order = order === "asc" ? "desc" : "asc";
    orderButton.innerHTML = icon(order === "asc" ? "arrowUp" : "arrowDown", 16);
    orderButton.title = order === "asc" ? "Ascending" : "Descending";
    load({ reset: true });
  });

  selectToggle.addEventListener("click", () => {
    selectionMode = !selectionMode;
    if (!selectionMode) selected.clear();
    renderResults();
  });

  editRulesButton?.addEventListener("click", () => {
    if (routeMagicShelfId) openMagicShelfById(routeMagicShelfId);
  });

  addToShelfButton?.addEventListener("click", () => {
    if (selected.size) promptAddToShelf(Array.from(selected));
  });

  clearSelectionButton?.addEventListener("click", () => {
    selected.clear();
    renderResults();
  });

  loadMoreButton?.addEventListener("click", () => load({ reset: false }));

  pageEl.querySelectorAll("[data-view]").forEach((button) => {
    button.addEventListener("click", () => {
      const next = button.dataset.view === "table" ? "table" : "grid";
      if (next === view) return;
      view = next;
      state.libraryView = view;
      localStorage.setItem(VIEW_KEY, view);
      pageEl.querySelectorAll("[data-view]").forEach((item) => {
        item.setAttribute("aria-pressed", item.dataset.view === view ? "true" : "false");
      });
      renderResults();
    });
  });

  /* ---- Filters popover -------------------------------------------------- */

  if (filtersButton && filterPopover) {
    filtersButton.addEventListener("click", (event) => {
      event.stopPropagation();
      const willOpen = filterPopover.hidden;
      filterPopover.hidden = !willOpen;
      filtersButton.setAttribute("aria-expanded", willOpen ? "true" : "false");
      if (willOpen) {
        syncFilterControls();
        filterPopover.querySelector("[data-filters-done]")?.focus();
      }
    });

    filterPopover.addEventListener("click", (event) => {
      event.stopPropagation();

      const formatButton = event.target.closest("[data-format]");
      if (formatButton) {
        const format = formatButton.dataset.format;
        if (filters.formats.has(format)) filters.formats.delete(format);
        else filters.formats.add(format);
        applyFiltersDebounced();
        return;
      }

      const tagButton = event.target.closest("[data-tag-option]");
      if (tagButton) {
        const value = tagButton.dataset.tagOption;
        filters.tag = filters.tag === value ? "" : value;
        applyFiltersDebounced();
        return;
      }

      const shelfButton = event.target.closest("[data-shelf-option]");
      if (shelfButton) {
        filters.shelfFilter = shelfButton.dataset.shelfOption || "";
        applyFiltersDebounced();
        return;
      }

      if (event.target.closest("[data-filters-clear]")) {
        filters.formats.clear();
        filters.tag = "";
        filters.shelfFilter = "";
        renderActiveChips();
        updateFilterBadge();
        syncFilterControls();
        load({ reset: true });
        return;
      }

      if (event.target.closest("[data-filters-done]")) {
        filterPopover.hidden = true;
        filtersButton.setAttribute("aria-expanded", "false");
      }
    });
  }

  function onDocumentPointerDown(event) {
    if (!filterPopover || filterPopover.hidden) return;
    const anchor = filtersButton?.parentElement;
    if (anchor && anchor.contains(event.target)) return;
    filterPopover.hidden = true;
    filtersButton?.setAttribute("aria-expanded", "false");
  }

  document.addEventListener("pointerdown", onDocumentPointerDown, true);

  activeFiltersEl?.addEventListener("click", (event) => {
    const remove = event.target.closest("[data-remove-filter]");
    if (!remove) return;
    const key = remove.dataset.removeFilter;
    if (key === "q") {
      query = "";
      searchInput.value = "";
    } else if (key === "tag") {
      filters.tag = "";
    } else if (key === "shelf") {
      filters.shelfFilter = "";
    } else if (key.startsWith("format:")) {
      filters.formats.delete(key.slice("format:".length));
    }
    applyFilters();
  });

  /* ---- Content interactions -------------------------------------------- */

  content.addEventListener("click", (event) => {
    // The overlay "Read" link must keep its default navigation.
    if (event.target.closest(".book-overlay-action--read")) return;

    const menuButton = event.target.closest("[data-menu]");
    if (menuButton) {
      event.preventDefault();
      event.stopPropagation();
      const node = menuButton.closest("[data-book-id]");
      const book = node && bookById.get(node.dataset.bookId);
      if (book) openMenu(menuButton, book);
      return;
    }

    const selectButton = event.target.closest("[data-select]");
    if (selectButton) {
      event.preventDefault();
      event.stopPropagation();
      const node = selectButton.closest("[data-book-id]");
      if (node) toggleSelected(node.dataset.bookId);
      return;
    }

    const rowCheckbox = event.target.closest("[data-row-select]");
    if (rowCheckbox) {
      event.stopPropagation();
      const node = rowCheckbox.closest("[data-book-id]");
      if (node) toggleSelected(node.dataset.bookId);
      return;
    }

    const openLink = event.target.closest("[data-open]");
    if (openLink) {
      event.preventDefault();
      const node = openLink.closest("[data-book-id]");
      if (node) {
        if (selectionMode) toggleSelected(node.dataset.bookId);
        else openDetail(node.dataset.bookId);
      }
      return;
    }

    const node = event.target.closest("[data-book-id]");
    if (!node) return;
    if (event.target.closest("button, a, input")) return;
    if (selectionMode) toggleSelected(node.dataset.bookId);
    else openDetail(node.dataset.bookId);
  });

  // Slice 3B hook buttons (upload, bulk ZIP, share) live inside the page.
  pageEl.addEventListener("click", (event) => {
    const refresh = event.target.closest("[data-refresh-metadata]");
    if (refresh) {
      if (refresh.disabled || selected.size === 0) return;
      openRefreshMetadataFlow(Array.from(selected).slice(0, 20), {
        libraryId: routeLibraryId || undefined,
        onChanged: () => load({ reset: true }),
      });
      return;
    }

    const hook = event.target.closest("[data-slice3b]");
    if (!hook || hook.disabled) return;
    requestSlice3b(hook.dataset.slice3b, {
      source: "library",
      bookIds: selected.size ? Array.from(selected) : [],
    });
  });

  /* ---- Infinite scroll -------------------------------------------------- */

  if ("IntersectionObserver" in window && sentinel) {
    observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry?.isIntersecting) load({ reset: false });
      },
      { rootMargin: "500px 0px" },
    );
    observer.observe(sentinel);
  }

  /* ---- Store subscriptions --------------------------------------------- */

  function updateShelfHeading() {
    if (!viewingShelf) return;
    shelf = (state.shelves || []).find((item) => item.id === routeShelfId) || shelf;
    if (shelf) {
      titleTextEl.textContent = shelf.name;
      subtitleEl.textContent = shelf.description || "Books in this shelf.";
    }
  }

  function updateLibraryHeading() {
    if (!viewingLibrary) return;
    const library = (state.libraries || []).find((item) => item.id === routeLibraryId);
    if (!library) return;
    titleTextEl.textContent = library.name;
    subtitleEl.textContent = library.description || "Browse this library.";
  }

  function updateMagicHeading() {
    if (!viewingMagic) return;
    magicShelf =
      (state.magicShelves || []).find((item) => item.id === routeMagicShelfId) || magicShelf;
    if (magicShelf) {
      titleTextEl.textContent = magicShelf.name;
      subtitleEl.textContent = "Books matching this saved filter.";
    }
  }

  const unbindShelves = on("shelves:changed", () => {
    updateShelfHeading();
    rebuildFilterOptions();
    renderActiveChips();
  });

  const unbindLibraries = on("libraries:changed", () => {
    updateLibraryHeading();
  });

  const unbindMagicShelves = on("magic-shelves:changed", () => {
    updateMagicHeading();
  });

  // Editing the filter of the shelf we're viewing should refresh the book list.
  function onMagicShelfChanged(event) {
    if (viewingMagic && event.detail?.id === routeMagicShelfId) {
      load({ reset: true });
    }
  }
  window.addEventListener("magic-shelf:changed", onMagicShelfChanged);

  const unbindTags = on("tags:changed", () => {
    rebuildFilterOptions();
  });

  /* ---- Focus hook (sidebar search) ------------------------------------- */

  function focusSearch() {
    searchInput.focus();
    searchInput.select();
  }
  window.addEventListener("library:focus-search", focusSearch);

  /* ---- Cleanup ---------------------------------------------------------- */

  const cleanup = () => {
    currentAbort?.abort();
    observer?.disconnect();
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    window.removeEventListener("library:focus-search", focusSearch);
    window.removeEventListener("magic-shelf:changed", onMagicShelfChanged);
    unbindShelves?.();
    unbindLibraries?.();
    unbindMagicShelves?.();
    unbindTags?.();
  };
  activeCleanup = cleanup;

  /* ---- Initial paint ---------------------------------------------------- */

  rebuildFilterOptions();
  updateFilterBadge();
  renderActiveChips();
  updateSelectionUI();
  showSkeletons();
  load({ reset: true });

  return { destroy: cleanup };
}
