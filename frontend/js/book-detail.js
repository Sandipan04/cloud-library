/**
 * book-detail.js — the book detail dialog.
 *
 * Two tabs share the modal: "Details" edits the record directly, while
 * "Search Metadata" embeds the metadata picker (Google Books / Open Library /
 * Hardcover) for a Current | Fetched compare-and-apply flow.
 *
 * Fields can be locked from the Details tab; locks are persisted via
 * `PATCH /api/books/:id { lockedFields }` and shown as icons on the read-only
 * metadata grid so it's obvious which values the picker may not overwrite.
 */

import { booksApi } from "./api.js";
import { icon } from "./icons.js";
import { DEFAULT_LIBRARY_ID, libraryName, libraryOptionsHtml } from "./libraries.js";
import { mountMetadataPicker } from "./metadata-picker.js";
import { setTags, state } from "./store.js";
import {
  confirmDialog,
  coverFallbackHtml,
  downloadBook,
  escapeHtml,
  formatBytes,
  formatDate,
  openModal,
  toast,
} from "./ui.js";

/** Fields that the metadata picker respects as locks. */
const LOCKABLE = new Set([
  "title",
  "subtitle",
  "authors",
  "isbn",
  "publisher",
  "description",
  "publishedDate",
  "language",
  "pageCount",
  "series",
  "seriesIndex",
]);

function textOrNull(value) {
  const trimmed = String(value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

function numberOrNull(value) {
  const trimmed = String(value ?? "").trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function metaItem(label, value, { key = "", locked = false, multiline = false } = {}) {
  return `
    <div class="meta-item"${key ? ` data-meta-key="${key}"` : ""}>
      <span class="meta-label">${escapeHtml(label)}${
        locked ? `<span class="meta-lock" title="Locked">${icon("lock", 11)}</span>` : ""
      }</span>
      <span class="meta-value">${multiline ? escapeHtml(value) : escapeHtml(value || "—")}</span>
    </div>`;
}

function lockButton(name, label, locked) {
  return `
    <button type="button" class="field-lock${locked ? " is-locked" : ""}" data-lock="${name}"
      aria-pressed="${locked}" title="${locked ? "Unlock" : "Lock"} ${escapeHtml(label)}">
      ${icon(locked ? "lock" : "unlock", 13)}
    </button>`;
}

function field({ label, name, value, type = "text", span = false, placeholder = "", locked = false }) {
  return `
    <div class="field"${span ? ' style="grid-column:1 / -1"' : ""}>
      <div class="field-label-row">
        <label class="field-label" for="bd-${name}">${escapeHtml(label)}</label>
        ${lockButton(name, label, locked)}
      </div>
      <input class="input" id="bd-${name}" name="${name}" type="${type}"
        value="${escapeHtml(value ?? "")}" placeholder="${escapeHtml(placeholder)}">
    </div>`;
}

/**
 * Open the detail modal for a book.
 *
 * @param {string} bookId
 * @param {object} [options]
 * @param {() => void} [options.onChanged] called after any successful mutation
 */
export async function openBookDetail(bookId, { onChanged } = {}) {
  let detail;
  try {
    const { data } = await booksApi.detail(bookId);
    detail = data;
  } catch (error) {
    toast(error.message || "Unable to load this book.", "error");
    return;
  }

  let currentTags = (detail.tags || []).map((tag) => tag.name || tag);
  const selectedShelfIds = new Set((detail.shelves || []).map((shelf) => shelf.id));
  const lockedFields = new Set(Array.isArray(detail.lockedFields) ? detail.lockedFields : []);

  let picker = null;

  /* ---- Content ---------------------------------------------------------- */

  const content = document.createElement("div");
  content.className = "book-detail";

  content.innerHTML = `
    <aside class="book-detail-cover">
      <div class="book-detail-cover-frame" data-cover-frame></div>
      <div class="book-detail-actions">
        <a class="btn btn--primary btn--block" href="reader.html?id=${encodeURIComponent(detail.id)}">
          ${icon("bookOpen", 16)} Read
        </a>
        <button type="button" class="btn btn--secondary btn--block" data-download>
          ${icon("download", 16)} Download
        </button>
        <button type="button" class="btn btn--danger-outline btn--block" data-delete>
          ${icon("trash", 16)} Delete
        </button>
      </div>
    </aside>

    <div class="book-detail-info">
      <div class="book-detail-heading" data-heading></div>

      <div class="bd-tabs" role="tablist" aria-label="Book detail sections">
        <button type="button" class="bd-tab" data-bd-tab="details" role="tab" aria-selected="true">Details</button>
        <button type="button" class="bd-tab" data-bd-tab="metadata" role="tab" aria-selected="false">Search Metadata</button>
      </div>

      <div class="bd-panel" data-bd-panel="details" role="tabpanel">
        <p class="detail-description" data-description></p>

        <div class="meta-grid" data-meta-display></div>

        <section class="detail-section">
          <div class="detail-section-title">
            <span>Metadata</span>
            <button type="button" class="btn btn--ghost btn--sm" data-toggle-edit>${icon("pencil", 14)} Edit</button>
          </div>
          <form class="metadata-form" data-metadata-form novalidate hidden
            style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-3)">
            ${field({ label: "Title", name: "title", value: detail.title, span: true, locked: lockedFields.has("title") })}
            ${field({ label: "Subtitle", name: "subtitle", value: detail.subtitle, span: true, locked: lockedFields.has("subtitle") })}
            ${field({ label: "Authors (comma separated)", name: "authors", value: (detail.authors || []).join(", "), span: true, locked: lockedFields.has("authors") })}
            ${field({ label: "ISBN", name: "isbn", value: detail.isbn, locked: lockedFields.has("isbn") })}
            ${field({ label: "Publisher", name: "publisher", value: detail.publisher, locked: lockedFields.has("publisher") })}
            ${field({ label: "Published date", name: "publishedDate", value: detail.publishedDate, placeholder: "2024 or 2024-05-01", locked: lockedFields.has("publishedDate") })}
            ${field({ label: "Language", name: "language", value: detail.language, placeholder: "en", locked: lockedFields.has("language") })}
            ${field({ label: "Page count", name: "pageCount", value: detail.pageCount, type: "number", locked: lockedFields.has("pageCount") })}
            ${field({ label: "Series", name: "series", value: detail.series, locked: lockedFields.has("series") })}
            ${field({ label: "Series index", name: "seriesIndex", value: detail.seriesIndex, type: "number", locked: lockedFields.has("seriesIndex") })}
            <div class="field" style="grid-column:1 / -1">
              <label class="field-label" for="bd-library">Library</label>
              <select class="select" id="bd-library" name="libraryId">${libraryOptionsHtml(
                detail.libraryId || DEFAULT_LIBRARY_ID,
              )}</select>
            </div>
            <div class="field" style="grid-column:1 / -1">
              <div class="field-label-row">
                <label class="field-label" for="bd-description">Description</label>
                ${lockButton("description", "Description", lockedFields.has("description"))}
              </div>
              <textarea class="textarea" id="bd-description" name="description" rows="4"
                placeholder="Synopsis or notes">${escapeHtml(detail.description || "")}</textarea>
            </div>
            <div class="field-error" data-form-error style="grid-column:1 / -1" hidden></div>
          </form>
        </section>

        <section class="detail-section">
          <div class="detail-section-title"><span>Tags</span></div>
          <div class="tag-list" data-tag-list></div>
          <div class="tag-input-row">
            <input class="input" type="text" data-tag-input placeholder="Add a tag and press Enter" maxlength="50">
            <button type="button" class="btn btn--secondary" data-add-tag>Add</button>
          </div>
          <div class="tag-suggestions" data-tag-suggestions></div>
        </section>

        <section class="detail-section">
          <div class="detail-section-title"><span>Shelves</span></div>
          <div class="shelf-picker" data-shelf-picker></div>
        </section>
      </div>

      <div class="bd-panel" data-bd-panel="metadata" role="tabpanel" hidden></div>
    </div>`;

  const coverFrame = content.querySelector("[data-cover-frame]");
  const headingEl = content.querySelector("[data-heading]");
  const descriptionEl = content.querySelector("[data-description]");
  const metaDisplay = content.querySelector("[data-meta-display]");
  const detailsPanel = content.querySelector('[data-bd-panel="details"]');
  const metadataPanel = content.querySelector('[data-bd-panel="metadata"]');
  const form = content.querySelector("[data-metadata-form]");
  const editButton = content.querySelector("[data-toggle-edit]");
  const formError = content.querySelector("[data-form-error]");

  /* ---- Render helpers --------------------------------------------------- */

  function lockBadge(key) {
    return lockedFields.has(key) ? `<span class="meta-lock" title="Locked">${icon("lock", 11)}</span>` : "";
  }

  function renderHeading() {
    headingEl.innerHTML = `
      <div class="book-detail-title" data-title>${escapeHtml(detail.title || "Untitled")}${lockBadge("title")}</div>
      <div class="book-detail-authors">${escapeHtml((detail.authors || []).join(", ") || "Unknown author")}${lockBadge("authors")}</div>
      <div class="book-detail-badges">
        <span class="badge badge--primary">${escapeHtml((detail.format || "").toUpperCase())}</span>
        ${detail.series ? `<span class="badge">${escapeHtml(detail.series)}${detail.seriesIndex != null ? ` #${escapeHtml(detail.seriesIndex)}` : ""}</span>` : ""}
        ${detail.pageCount ? `<span class="badge">${detail.pageCount} pages</span>` : ""}
        ${detail.progress?.percentage != null ? `<span class="badge">${Math.round(detail.progress.percentage)}% read</span>` : ""}
      </div>`;
  }

  function renderDescription() {
    descriptionEl.innerHTML = `${escapeHtml(detail.description || "No description available.")}${lockBadge("description")}`;
  }

  function renderMeta() {
    const library = libraryName(detail.libraryId || DEFAULT_LIBRARY_ID) || "Default library";
    metaDisplay.innerHTML = `
      ${metaItem("ISBN", detail.isbn, { key: "isbn", locked: lockedFields.has("isbn") })}
      ${metaItem("Publisher", detail.publisher, { key: "publisher", locked: lockedFields.has("publisher") })}
      ${metaItem("Published", detail.publishedDate, { key: "publishedDate", locked: lockedFields.has("publishedDate") })}
      ${metaItem("Language", detail.language, { key: "language", locked: lockedFields.has("language") })}
      ${metaItem("Series", detail.series, { key: "series", locked: lockedFields.has("series") })}
      ${metaItem("Series index", detail.seriesIndex, { key: "seriesIndex", locked: lockedFields.has("seriesIndex") })}
      ${metaItem("Library", library)}
      ${metaItem("File size", formatBytes(detail.fileSize))}
      ${metaItem("Added", formatDate(detail.createdAt))}`;
  }

  function renderCover() {
    coverFrame.innerHTML = "";
    if (detail.coverUrl) {
      const img = document.createElement("img");
      const bust = detail.coverUrl.includes("?") ? "&" : "?";
      img.src = `${detail.coverUrl}${bust}v=${Date.now()}`;
      img.alt = "";
      img.addEventListener("error", () => {
        coverFrame.innerHTML = coverFallbackHtml(detail);
      });
      coverFrame.appendChild(img);
    } else {
      coverFrame.innerHTML = coverFallbackHtml(detail);
    }
  }

  function syncFormValues() {
    const values = {
      title: detail.title,
      subtitle: detail.subtitle,
      authors: (detail.authors || []).join(", "),
      isbn: detail.isbn,
      publisher: detail.publisher,
      publishedDate: detail.publishedDate,
      language: detail.language,
      pageCount: detail.pageCount,
      series: detail.series,
      seriesIndex: detail.seriesIndex,
      description: detail.description,
    };
    for (const [name, value] of Object.entries(values)) {
      const control = form.elements[name];
      if (control) control.value = value ?? "";
    }
  }

  function updateLockButtons() {
    detailsPanel.querySelectorAll("[data-lock]").forEach((button) => {
      const key = button.dataset.lock;
      const locked = lockedFields.has(key);
      button.classList.toggle("is-locked", locked);
      button.setAttribute("aria-pressed", String(locked));
      button.title = `${locked ? "Unlock" : "Lock"} ${key}`;
      button.innerHTML = icon(locked ? "lock" : "unlock", 13);
    });
  }

  /** Re-render every detail surface from the current `detail` record. */
  function renderDetails() {
    renderHeading();
    renderDescription();
    renderMeta();
    renderCover();
    syncFormValues();
    updateLockButtons();
  }

  renderDetails();

  /* ---- Tags ------------------------------------------------------------- */

  const tagList = content.querySelector("[data-tag-list]");
  const tagInput = content.querySelector("[data-tag-input]");
  const suggestionsEl = content.querySelector("[data-tag-suggestions]");

  function renderTags() {
    tagList.innerHTML = currentTags.length
      ? currentTags
          .map(
            (tag) => `
              <span class="tag-pill">${escapeHtml(tag)}
                <button type="button" data-remove-tag="${escapeHtml(tag)}" aria-label="Remove ${escapeHtml(tag)}">
                  ${icon("x", 10)}
                </button>
              </span>`,
          )
          .join("")
      : `<span class="settings-note">No tags yet.</span>`;
    renderSuggestions();
  }

  function renderSuggestions() {
    const query = tagInput.value.trim().toLowerCase();
    const available = (state.tags || [])
      .map((tag) => tag.name)
      .filter((name) => !currentTags.includes(name))
      .filter((name) => (query ? name.toLowerCase().includes(query) : true))
      .slice(0, 12);

    suggestionsEl.innerHTML = available.length
      ? available
          .map(
            (name) =>
              `<button type="button" class="tag-suggestion" data-suggest-tag="${escapeHtml(name)}">${escapeHtml(name)}</button>`,
          )
          .join("")
      : "";
  }

  function addTag(raw) {
    const name = String(raw || "").trim().slice(0, 50);
    if (!name) return;
    if (!currentTags.some((existing) => existing.toLowerCase() === name.toLowerCase())) {
      currentTags.push(name);
    }
    tagInput.value = "";
    renderTags();
  }

  tagList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-tag]");
    if (!button) return;
    currentTags = currentTags.filter((tag) => tag !== button.dataset.removeTag);
    renderTags();
  });

  suggestionsEl.addEventListener("click", (event) => {
    const button = event.target.closest("[data-suggest-tag]");
    if (button) addTag(button.dataset.suggestTag);
  });

  content.querySelector("[data-add-tag]").addEventListener("click", () => addTag(tagInput.value));
  tagInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      addTag(tagInput.value);
    }
  });
  tagInput.addEventListener("input", renderSuggestions);

  /* ---- Shelves ---------------------------------------------------------- */

  const shelfPicker = content.querySelector("[data-shelf-picker]");
  const shelves = state.shelves || [];
  if (shelves.length) {
    shelfPicker.innerHTML = shelves
      .map(
        (shelf) => `
          <label class="checkbox-field">
            <input type="checkbox" data-shelf-checkbox="${escapeHtml(shelf.id)}"
              ${selectedShelfIds.has(shelf.id) ? "checked" : ""}>
            <span>${escapeHtml(shelf.name)}</span>
          </label>`,
      )
      .join("");
    shelfPicker.addEventListener("change", (event) => {
      const checkbox = event.target.closest("[data-shelf-checkbox]");
      if (!checkbox) return;
      if (checkbox.checked) selectedShelfIds.add(checkbox.dataset.shelfCheckbox);
      else selectedShelfIds.delete(checkbox.dataset.shelfCheckbox);
    });
  } else {
    shelfPicker.innerHTML = `<span class="settings-note">No shelves yet. Create one from the sidebar.</span>`;
  }

  /* ---- Lock toggles (details panel only) -------------------------------- */

  detailsPanel.addEventListener("click", (event) => {
    const button = event.target.closest("[data-lock]");
    if (!button) return;
    const key = button.dataset.lock;
    if (!LOCKABLE.has(key)) return;
    if (lockedFields.has(key)) lockedFields.delete(key);
    else lockedFields.add(key);
    updateLockButtons();
    renderHeading();
    renderDescription();
    renderMeta();
  });

  /* ---- Metadata edit toggle -------------------------------------------- */

  editButton.addEventListener("click", () => {
    const showing = !form.hidden;
    form.hidden = showing;
    metaDisplay.hidden = !showing;
    editButton.innerHTML = showing
      ? `${icon("pencil", 14)} Edit`
      : `${icon("x", 14)} Close form`;
  });

  /* ---- Tabs ------------------------------------------------------------- */

  function activateTab(tab) {
    content.querySelectorAll("[data-bd-tab]").forEach((button) => {
      button.setAttribute("aria-selected", String(button.dataset.bdTab === tab));
    });
    detailsPanel.hidden = tab !== "details";
    metadataPanel.hidden = tab !== "metadata";
    if (tab === "metadata") mountPicker();
  }

  function mountPicker() {
    if (picker) return;
    picker = mountMetadataPicker(metadataPanel, {
      book: detail,
      libraryId: detail.libraryId || DEFAULT_LIBRARY_ID,
      autoSearch: true,
      onApplied: async (book) => {
        // Pull the freshest record (covers, tags, locks) after the apply.
        try {
          const { data } = await booksApi.detail(detail.id);
          detail = data;
        } catch {
          detail = { ...detail, ...book };
        }
        lockedFields.clear();
        for (const key of Array.isArray(detail.lockedFields) ? detail.lockedFields : []) {
          lockedFields.add(key);
        }
        currentTags = (detail.tags || []).map((tag) => tag.name || tag);
        renderDetails();
        renderTags();
        onChanged?.();
      },
    });
  }

  content.querySelectorAll("[data-bd-tab]").forEach((button) => {
    button.addEventListener("click", () => activateTab(button.dataset.bdTab));
  });

  /* ---- Footer ----------------------------------------------------------- */

  const footer = document.createElement("div");
  footer.className = "modal-footer--spread";
  footer.style.display = "contents";
  footer.innerHTML = `
    <button type="button" class="btn btn--secondary" data-close>Close</button>
    <button type="button" class="btn btn--primary" data-save>${icon("check", 16)} Save changes</button>`;

  const dialog = openModal({
    title: detail.title || "Book details",
    size: "wide",
    content,
    footer,
    onClose: () => picker?.destroy(),
  });

  footer.querySelector("[data-close]").addEventListener("click", () => dialog.close());

  /* ---- Actions ---------------------------------------------------------- */

  content.querySelector("[data-download]").addEventListener("click", () => downloadBook(detail));

  content.querySelector("[data-delete]").addEventListener("click", async () => {
    const confirmed = await confirmDialog({
      title: "Delete this book?",
      message: `“${detail.title}” and its file will be permanently removed.`,
      confirmLabel: "Delete book",
    });
    if (!confirmed) return;
    try {
      await booksApi.remove(detail.id);
      toast("Book deleted.", "success");
      dialog.close();
      onChanged?.();
    } catch (error) {
      toast(error.message || "Unable to delete the book.", "error");
    }
  });

  /* ---- Save ------------------------------------------------------------- */

  const saveButton = footer.querySelector("[data-save]");

  saveButton.addEventListener("click", async () => {
    formError.hidden = true;

    const title = form.elements.title.value.trim();
    if (!title) {
      formError.textContent = "Title is required.";
      formError.hidden = false;
      form.elements.title.focus();
      return;
    }

    const authors = form.elements.authors.value
      .split(",")
      .map((author) => author.trim())
      .filter(Boolean)
      .slice(0, 50);

    const payload = {
      title,
      subtitle: textOrNull(form.elements.subtitle.value),
      authors,
      isbn: textOrNull(form.elements.isbn.value),
      publisher: textOrNull(form.elements.publisher.value),
      description: textOrNull(form.elements.description.value),
      publishedDate: textOrNull(form.elements.publishedDate.value),
      language: textOrNull(form.elements.language.value),
      pageCount: numberOrNull(form.elements.pageCount.value),
      series: textOrNull(form.elements.series.value),
      seriesIndex: numberOrNull(form.elements.seriesIndex.value),
      libraryId: form.elements.libraryId.value || DEFAULT_LIBRARY_ID,
      tags: currentTags,
      shelfIds: Array.from(selectedShelfIds),
      lockedFields: Array.from(lockedFields),
    };

    saveButton.disabled = true;
    const previous = saveButton.innerHTML;
    saveButton.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>Saving…</span>`;

    try {
      await booksApi.update(detail.id, payload);
      // Refresh the shared tag list so filters/suggestions stay current.
      booksApi
        .tags()
        .then(({ data }) => setTags(data || []))
        .catch(() => {});

      toast("Changes saved.", "success");
      dialog.close();
      onChanged?.();
    } catch (error) {
      saveButton.disabled = false;
      saveButton.innerHTML = previous;
      formError.textContent = error.message || "Unable to save changes.";
      formError.hidden = false;
      if (!form.hidden) form.elements.title.focus();
    }
  });

  renderTags();
}
