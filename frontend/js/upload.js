/**
 * upload.js — Upload & Review modal for Slice 3B.
 *
 * Files are read entirely in the browser (see metadata.js), reviewed in an
 * editable table, then uploaded directly to R2:
 *
 *   POST /api/uploads/presign  →  PUT <presigned>  →  POST /api/books
 *
 * A batch is capped at 50 files; extraction runs 3 at a time and uploads 2 at a
 * time. Failed items can be retried individually and cancelling an item aborts
 * its in-flight request and frees the R2 intent.
 */

import { booksApi, uploadsApi } from "./api.js";
import { icon } from "./icons.js";
import { DEFAULT_LIBRARY_ID, libraryOptionsHtml } from "./libraries.js";
import { setTags, state } from "./store.js";
import { escapeHtml, openModal, toast } from "./ui.js";
import {
  bookFormatFromFilename,
  extractMetadata,
  fetchIsbnMetadata,
  fetchProviderCover,
  metadataFieldsFromResult,
  normalizeIsbn,
  providerLabel,
  proxiedCoverUrl,
  searchMetadata,
} from "./metadata.js";

const MAX_BATCH = 50;
const EXTRACT_CONCURRENCY = 3;
const UPLOAD_CONCURRENCY = 2;
const DUPLICATE_CONCURRENCY = 2;
const ACCEPT = ".epub,.pdf,.cbz";

/** Active modal session; null when the dialog is closed. */
let session = null;

/**
 * Library that new uploads default to.
 *
 * Uses the library currently in view when the user is browsing `#/library/:id`,
 * otherwise falls back to the stable default library.
 */
function defaultLibraryId() {
  const route = state.route || {};
  const active = route.view === "library" ? route.libraryId : null;
  if (active && (state.libraries || []).some((library) => library.id === active)) {
    return active;
  }
  return DEFAULT_LIBRARY_ID;
}

export function initUpload() {
  window.addEventListener("slice3b:upload", (event) => {
    event.preventDefault();
    openUploadModal();
  });
}

/* ------------------------------------------------------------------------- */
/* Modal lifecycle                                                           */
/* ------------------------------------------------------------------------- */

function openUploadModal() {
  if (session) {
    session.fileInput?.click();
    return;
  }

  const content = document.createElement("div");
  content.className = "up";
  content.innerHTML = `
    <div class="up-dropzone" data-dropzone tabindex="0" role="button"
      aria-label="Add book files">
      <span class="up-dropzone-icon">${icon("upload", 26)}</span>
      <strong>Drop books here</strong>
      <span class="up-dropzone-hint">EPUB, PDF or CBZ · up to ${MAX_BATCH} files per batch</span>
      <button type="button" class="btn btn--secondary btn--sm" data-browse>Choose files</button>
      <input type="file" data-file-input accept="${ACCEPT}" multiple hidden>
    </div>
    <div class="up-list" data-list></div>
    <div class="up-empty" data-empty>
      ${icon("upload", 22)}
      <span>No files added yet.</span>
    </div>`;

  const footer = document.createElement("div");
  footer.style.display = "contents";
  footer.innerHTML = `
    <span class="up-footer-note" data-footer-note></span>
    <span class="up-footer-spacer"></span>
    <button type="button" class="btn btn--secondary" data-add disabled>Add files</button>
    <button type="button" class="btn btn--primary" data-upload disabled>
      ${icon("upload", 16)} Upload books
    </button>`;

  const dialog = openModal({
    title: "Upload & review",
    subtitle: "Metadata and covers are extracted in your browser before anything is uploaded.",
    size: "wide",
    content,
    footer,
    onClose: () => closeSession(),
  });

  session = {
    dialog,
    items: [],
    seq: 0,
    controllers: new Set(),
    intents: new Set(),
    extracting: 0,
    extractQueue: [],
    duplicateQueue: [],
    duplicateActive: 0,
    uploading: false,
    canceled: false,
    fileInput: content.querySelector("[data-file-input]"),
    dropzone: content.querySelector("[data-dropzone]"),
    listEl: content.querySelector("[data-list]"),
    emptyEl: content.querySelector("[data-empty]"),
    footerNote: footer.querySelector("[data-footer-note]"),
    uploadButton: footer.querySelector("[data-upload]"),
    addButton: footer.querySelector("[data-add]"),
    removeDocumentDrop: null,
  };

  wireModal();

  // Keep a dropped file from navigating the page while the dialog is open.
  const blockDrop = (event) => event.preventDefault();
  document.addEventListener("dragover", blockDrop);
  document.addEventListener("drop", blockDrop);
  session.removeDocumentDrop = () => {
    document.removeEventListener("dragover", blockDrop);
    document.removeEventListener("drop", blockDrop);
  };

  updateFooter();
}

function closeSession() {
  if (!session) return;
  const active = session;

  active.canceled = true;
  for (const controller of active.controllers) {
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  }
  for (const uploadId of Array.from(active.intents)) {
    uploadsApi.cancel(uploadId).catch(() => {});
  }
  active.intents.clear();

  for (const item of active.items) {
    if (item.coverUrl) URL.revokeObjectURL(item.coverUrl);
  }
  active.removeDocumentDrop?.();

  if (active.items.some((item) => item.status === "done")) {
    window.dispatchEvent(new CustomEvent("library:refresh", { detail: { reason: "upload" } }));
  }
  session = null;
}

function wireModal() {
  const { dropzone, fileInput, addButton, uploadButton } = session;

  const openPicker = () => fileInput.click();

  dropzone.addEventListener("click", (event) => {
    if (event.target.closest("[data-browse]")) return;
    if (event.target === fileInput) return;
    openPicker();
  });
  dropzone.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openPicker();
    }
  });
  dropzone.querySelector("[data-browse]").addEventListener("click", (event) => {
    event.stopPropagation();
    openPicker();
  });

  fileInput.addEventListener("change", () => {
    addFiles(fileInput.files);
    fileInput.value = "";
  });

  for (const type of ["dragenter", "dragover"]) {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.add("is-dragover");
    });
  }
  for (const type of ["dragleave", "dragend"]) {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      if (type === "dragleave" && dropzone.contains(event.relatedTarget)) return;
      dropzone.classList.remove("is-dragover");
    });
  }
  dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropzone.classList.remove("is-dragover");
    addFiles(event.dataTransfer?.files);
  });

  addButton.addEventListener("click", openPicker);
  uploadButton.addEventListener("click", () => uploadAll());
}

/* ------------------------------------------------------------------------- */
/* Queueing & extraction                                                     */
/* ------------------------------------------------------------------------- */

function addFiles(fileList) {
  if (!session || !fileList) return;
  const files = Array.from(fileList);
  if (!files.length) return;

  const accepted = [];
  let rejected = 0;
  for (const file of files) {
    if (bookFormatFromFilename(file.name)) accepted.push(file);
    else rejected += 1;
  }

  const room = MAX_BATCH - session.items.length;
  if (room <= 0) {
    toast(`A batch is limited to ${MAX_BATCH} files.`, "info");
    return;
  }

  const batch = accepted.slice(0, room);
  const overflow = accepted.length - batch.length;

  for (const file of batch) {
    const item = createItem(file);
    session.items.push(item);
    session.listEl.appendChild(createItemRow(item));
    enqueueExtraction(item);
  }

  if (rejected) {
    toast(
      `${rejected} file${rejected === 1 ? " was" : "s were"} skipped — only EPUB, PDF and CBZ are supported.`,
      "error",
    );
  }
  if (overflow > 0) {
    toast(`Only ${MAX_BATCH} files can be uploaded per batch; ${overflow} skipped.`, "info");
  }

  updateEmptyState();
  updateFooter();
}

function createItem(file) {
  const info = bookFormatFromFilename(file.name);
  return {
    id: `up-${(session.seq += 1)}`,
    file,
    format: info.format,
    contentType: info.contentType,
    status: "queued",
    statusLabel: "Queued",
    progress: 0,
    error: "",
    warning: "",
    meta: {
      title: baseName(file.name),
      subtitle: "",
      authors: [],
      isbn: "",
      publisher: "",
      description: "",
      publishedDate: "",
      language: "",
      pageCount: null,
      series: "",
      seriesIndex: null,
    },
    tags: [],
    shelfIds: new Set(),
    libraryId: defaultLibraryId(),
    cover: null,
    coverUrl: null,
    coverSource: null,
    matches: [],
    duplicateOf: null,
    duplicateRequestId: 0,
    providerSource: null,
    bookUploadId: null,
    coverUploadId: null,
    busy: false,
    row: null,
  };
}

function enqueueExtraction(item) {
  session.extractQueue.push(item);
  pumpExtraction();
}

function pumpExtraction() {
  const active = session;
  if (!active) return;
  while (active.extracting < EXTRACT_CONCURRENCY && active.extractQueue.length) {
    const item = active.extractQueue.shift();
    active.extracting += 1;
    extractItem(item)
      .catch(() => {})
      .finally(() => {
        active.extracting -= 1;
        if (session === active) pumpExtraction();
      });
  }
}

async function extractItem(item) {
  item.status = "extracting";
  item.statusLabel = "Reading metadata…";
  renderStatus(item);

  try {
    const extracted = await extractMetadata(item.file);
    Object.assign(item.meta, {
      title: extracted.meta.title || item.meta.title,
      subtitle: extracted.meta.subtitle || "",
      authors: extracted.meta.authors || [],
      isbn: extracted.meta.isbn || "",
      publisher: extracted.meta.publisher || "",
      description: extracted.meta.description || "",
      publishedDate: extracted.meta.publishedDate || "",
      language: extracted.meta.language || "",
      pageCount: extracted.meta.pageCount ?? null,
      series: extracted.meta.series || "",
      seriesIndex: extracted.meta.seriesIndex ?? null,
    });
    item.format = extracted.format;
    item.contentType = extracted.contentType;
    item.fileHash = extracted.fileHash || null;
    item.warning = extracted.warning || "";
    if (extracted.cover) setCover(item, extracted.cover, "extracted");
    for (const tag of extracted.tagsHint || []) addTagValue(item, tag);
  } catch (error) {
    item.warning = error?.message || "Metadata could not be read from this file.";
  }

  item.status = "review";
  item.statusLabel = "";
  syncInputs(item);
  renderCover(item);
  renderTags(item);
  renderStatus(item);
  renderWarnings(item);
  updateFooter();
  queueDuplicateCheck(item);
}

/* ------------------------------------------------------------------------- */
/* Row rendering                                                             */
/* ------------------------------------------------------------------------- */

function createItemRow(item) {
  const row = document.createElement("div");
  row.className = "up-item";
  row.dataset.itemId = item.id;

  const extraField = (name, label, placeholder = "", type = "text") => `
    <div class="field">
      <label class="field-label">${escapeHtml(label)}</label>
      <input class="input" data-field="${name}" type="${type}" placeholder="${escapeHtml(placeholder)}">
    </div>`;

  row.innerHTML = `
    <div class="up-item-main">
      <div class="up-cover" data-cover></div>
      <div class="up-fields">
        <div class="up-field-row">
          <input class="input up-input" data-field="title" placeholder="Title" aria-label="Title">
          <span class="badge up-format" data-format>${escapeHtml((item.format || "").toUpperCase())}</span>
        </div>
        <input class="input up-input" data-field="authors" placeholder="Authors, comma separated" aria-label="Authors">
        <div class="up-isbn-row">
          <input class="input up-input" data-field="isbn" placeholder="ISBN" aria-label="ISBN" inputmode="numeric">
          <button type="button" class="btn btn--soft btn--sm" data-fetch>
            ${icon("search", 13)} Fetch
          </button>
        </div>
        <div class="up-library-row">
          <span class="up-library-label">${icon("library", 14)} Library</span>
          <select class="select up-library-select" data-library-select aria-label="Destination library">
            ${libraryOptionsHtml(item.libraryId)}
          </select>
        </div>
      </div>
      <div class="up-status" data-status></div>
      <div class="up-actions">
        <button type="button" class="icon-button" data-expand aria-label="More fields" aria-expanded="false">
          ${icon("chevronDown", 16)}
        </button>
        <button type="button" class="icon-button" data-remove aria-label="Remove file">${icon("x", 16)}</button>
      </div>
    </div>

    <div class="up-item-extra" data-extra hidden>
      <div class="up-extra-grid">
        ${extraField("subtitle", "Subtitle")}
        ${extraField("publisher", "Publisher")}
        ${extraField("publishedDate", "Published date", "2024 or 2024-05-01")}
        ${extraField("language", "Language", "en")}
        ${extraField("pageCount", "Page count", "", "number")}
        ${extraField("series", "Series")}
        ${extraField("seriesIndex", "Series index", "", "number")}
      </div>

      <div class="field">
        <label class="field-label">Description</label>
        <textarea class="textarea" data-field="description" rows="3" placeholder="Synopsis or notes"></textarea>
      </div>

      <div class="field">
        <label class="field-label">Tags</label>
        <div class="tag-list up-tag-list" data-tag-list></div>
        <div class="tag-input-row">
          <input class="input" data-tag-input placeholder="Add a tag and press Enter" maxlength="50">
          <button type="button" class="btn btn--secondary" data-add-tag>Add</button>
        </div>
        <div class="tag-suggestions" data-tag-suggestions></div>
      </div>

      <div class="field">
        <label class="field-label">Shelves</label>
        <div class="shelf-picker" data-shelf-picker></div>
      </div>

      <div class="up-matches" data-matches hidden></div>
      <div class="up-warning" data-warning hidden></div>
      <div class="up-error" data-error hidden></div>
    </div>`;

  item.row = row;
  wireRow(item, row);
  syncInputs(item);
  renderCover(item);
  renderTags(item);
  renderShelves(item);
  renderStatus(item);
  updateFooter();
  return row;
}

function wireRow(item, row) {
  row.addEventListener("input", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const field = target.dataset.field;
    if (!field) return;
    const value = target.value;
    if (field === "authors") {
      item.meta.authors = value.split(",").map((name) => name.trim()).filter(Boolean);
    } else if (field === "pageCount") {
      item.meta.pageCount = intOrNull(value);
    } else if (field === "seriesIndex") {
      item.meta.seriesIndex = floatOrNull(value);
    } else {
      item.meta[field] = value;
    }
  });

  row.addEventListener("blur", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.dataset.field !== "isbn") return;
    const isbn = normalizeIsbn(target.value);
    if (isbn) {
      target.value = isbn;
      item.meta.isbn = isbn;
    }
  }, true);

  row.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;

    if (target.closest("[data-fetch]")) {
      fetchMetadata(item);
      return;
    }
    if (target.closest("[data-expand]")) {
      toggleExtra(item);
      return;
    }
    if (target.closest("[data-remove]")) {
      removeItem(item);
      return;
    }
    if (target.closest("[data-retry]")) {
      if (!item.busy) uploadItem(item);
      return;
    }
    if (target.closest("[data-add-tag]")) {
      addTagValue(item, row.querySelector("[data-tag-input]").value);
      row.querySelector("[data-tag-input]").value = "";
      renderTags(item);
      return;
    }
    const removeTag = target.closest("[data-remove-tag]");
    if (removeTag) {
      const name = removeTag.dataset.removeTag;
      item.tags = item.tags.filter((tag) => tag !== name);
      renderTags(item);
      return;
    }
    const suggestion = target.closest("[data-suggest-tag]");
    if (suggestion) {
      addTagValue(item, suggestion.dataset.suggestTag);
      renderTags(item);
      return;
    }
    const match = target.closest("[data-match-index]");
    if (match) {
      applyMatch(item, Number(match.dataset.matchIndex));
    }
  });

  row.addEventListener("keydown", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (!target.matches("[data-tag-input]")) return;
    if (event.key !== "Enter") return;
    event.preventDefault();
    addTagValue(item, target.value);
    target.value = "";
    renderTags(item);
  });

  const tagInput = row.querySelector("[data-tag-input]");
  tagInput.addEventListener("input", () => renderSuggestions(item));

  row.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const librarySelect = target.closest("[data-library-select]");
    if (librarySelect) {
      item.libraryId = librarySelect.value || DEFAULT_LIBRARY_ID;
      return;
    }
    const shelfId = target.dataset.shelfCheckbox;
    if (!shelfId) return;
    if (target.checked) item.shelfIds.add(shelfId);
    else item.shelfIds.delete(shelfId);
  });
}

function toggleExtra(item) {
  const extra = item.row.querySelector("[data-extra]");
  const button = item.row.querySelector("[data-expand]");
  const showing = extra.hidden;
  extra.hidden = !showing;
  button.setAttribute("aria-expanded", showing ? "true" : "false");
  button.classList.toggle("is-open", showing);
}

function syncInputs(item) {
  if (!item.row) return;
  for (const input of item.row.querySelectorAll("[data-field]")) {
    const field = input.dataset.field;
    let value = item.meta[field];
    if (field === "authors") value = (item.meta.authors || []).join(", ");
    if (value === null || value === undefined) value = "";
    if (document.activeElement !== input) input.value = value;
  }
}

function renderCover(item) {
  const el = item.row?.querySelector("[data-cover]");
  if (!el) return;
  if (item.coverUrl) {
    el.innerHTML = `<img src="${item.coverUrl}" alt="" loading="lazy">`;
  } else {
    el.innerHTML = `<span class="up-cover-placeholder">${icon(item.format === "pdf" ? "bookOpen" : "image", 18)}</span>`;
  }
}

function setCover(item, blob, source) {
  if (item.coverUrl) URL.revokeObjectURL(item.coverUrl);
  item.cover = blob;
  item.coverSource = source;
  item.coverUrl = blob ? URL.createObjectURL(blob) : null;
  renderCover(item);
}

function renderStatus(item) {
  const el = item.row?.querySelector("[data-status]");
  if (!el) return;

  if (item.status === "extracting") {
    el.innerHTML = `<span class="spinner"></span><span class="up-status-text">${escapeHtml(item.statusLabel || "Reading…")}</span>`;
    return;
  }
  if (item.status === "uploading") {
    const percent = Math.round(item.progress);
    el.innerHTML = `
      <div class="progress"><div class="progress-bar" style="width:${percent}%"></div></div>
      <span class="up-status-text">${percent}%</span>`;
    return;
  }
  if (item.status === "done") {
    el.innerHTML = `<span class="badge badge--success">${icon("check", 12)} Uploaded</span>`;
    return;
  }
  if (item.status === "error") {
    el.innerHTML = `
      <span class="badge badge--danger">Failed</span>
      <button type="button" class="btn btn--ghost btn--sm" data-retry>${icon("refresh", 12)} Retry</button>`;
    return;
  }
  if (item.status === "canceled") {
    el.innerHTML = `<span class="badge">Canceled</span>`;
    return;
  }
  if (item.status === "queued") {
    el.innerHTML = `<span class="badge">Queued</span>`;
    return;
  }
  el.innerHTML = `<span class="badge">Ready</span>`;
}

function renderProgress(item) {
  const el = item.row?.querySelector("[data-status]");
  if (!el) return;
  const percent = Math.max(0, Math.min(100, Math.round(item.progress)));
  const bar = el.querySelector(".progress-bar");
  const text = el.querySelector(".up-status-text");
  if (bar) bar.style.width = `${percent}%`;
  if (text) text.textContent = `${percent}%`;
}

function renderWarnings(item) {
  const el = item.row?.querySelector("[data-warning]");
  const errorEl = item.row?.querySelector("[data-error]");
  const messages = [];

  if (item.warning) messages.push(item.warning);
  if (item.duplicateOf) {
    messages.push(
      item.duplicateOf.title
        ? `Possible duplicate of “${item.duplicateOf.title}” in your library.`
        : "This file appears to be a duplicate of a book already in your library.",
    );
  }
  const batchDuplicate = findBatchDuplicate(item);
  if (batchDuplicate) messages.push("Another file in this batch has the same title.");

  if (el) {
    el.hidden = messages.length === 0;
    el.innerHTML = messages
      .map(
        (message) =>
          `<div class="up-warning-row">${icon("alert", 14)}<span>${escapeHtml(message)}</span></div>`,
      )
      .join("");
  }

  if (errorEl) {
    errorEl.hidden = !item.error;
    errorEl.textContent = item.error || "";
  }
}

/* ------------------------------------------------------------------------- */
/* Tags & shelves                                                            */
/* ------------------------------------------------------------------------- */

function addTagValue(item, raw) {
  const name = String(raw || "").trim().slice(0, 50);
  if (!name) return;
  if (!item.tags.some((tag) => tag.toLowerCase() === name.toLowerCase())) item.tags.push(name);
  renderTags(item);
}

function renderTags(item) {
  const list = item.row?.querySelector("[data-tag-list]");
  if (!list) return;
  list.innerHTML = item.tags.length
    ? item.tags
        .map(
          (tag) => `
            <span class="tag-pill">${escapeHtml(tag)}
              <button type="button" data-remove-tag="${escapeHtml(tag)}" aria-label="Remove ${escapeHtml(tag)}">
                ${icon("x", 10)}
              </button>
            </span>`,
        )
        .join("")
    : `<span class="up-muted">No tags yet.</span>`;
  renderSuggestions(item);
}

function renderSuggestions(item) {
  const el = item.row?.querySelector("[data-tag-suggestions]");
  if (!el) return;
  const input = item.row.querySelector("[data-tag-input]");
  const query = (input?.value || "").trim().toLowerCase();
  const available = (state.tags || [])
    .map((tag) => tag.name)
    .filter((name) => name && !item.tags.some((tag) => tag.toLowerCase() === name.toLowerCase()))
    .filter((name) => (query ? name.toLowerCase().includes(query) : true))
    .slice(0, 10);

  el.innerHTML = available
    .map(
      (name) =>
        `<button type="button" class="tag-suggestion" data-suggest-tag="${escapeHtml(name)}">${escapeHtml(name)}</button>`,
    )
    .join("");
}

function renderShelves(item) {
  const el = item.row?.querySelector("[data-shelf-picker]");
  if (!el) return;
  const shelves = state.shelves || [];
  if (!shelves.length) {
    el.innerHTML = `<span class="up-muted">No shelves yet.</span>`;
    return;
  }
  el.innerHTML = shelves
    .map(
      (shelf) => `
        <label class="checkbox-field">
          <input type="checkbox" data-shelf-checkbox="${escapeHtml(shelf.id)}"
            ${item.shelfIds.has(shelf.id) ? "checked" : ""}>
          <span>${escapeHtml(shelf.name)}</span>
        </label>`,
    )
    .join("");
}

/* ------------------------------------------------------------------------- */
/* Duplicate detection                                                       */
/* ------------------------------------------------------------------------- */

function queueDuplicateCheck(item) {
  if (!session || !session.items.includes(item)) return;
  session.duplicateQueue.push(item);
  pumpDuplicateChecks();
}

function pumpDuplicateChecks() {
  const active = session;
  if (!active) return;
  while (active.duplicateActive < DUPLICATE_CONCURRENCY && active.duplicateQueue.length) {
    const item = active.duplicateQueue.shift();
    active.duplicateActive += 1;
    checkDuplicates(item).finally(() => {
      active.duplicateActive -= 1;
      if (session === active) pumpDuplicateChecks();
    });
  }
}

async function checkDuplicates(item) {
  const isbn = normalizeIsbn(item.meta.isbn);
  const title = String(item.meta.title || "").trim();
  if (!isbn && title.length < 3) {
    item.duplicateOf = null;
    renderWarnings(item);
    return;
  }

  const requestId = (item.duplicateRequestId += 1);
  try {
    const { data } = await booksApi.list({
      q: isbn || title.slice(0, 60),
      per_page: 8,
    });
    if (!session || item.duplicateRequestId !== requestId) return;
    const list = Array.isArray(data) ? data : [];
    const match = list.find((book) => {
      if (isbn) return normalizeIsbn(book.isbn) === isbn;
      return (
        normalizeTitle(book.title) === normalizeTitle(title) &&
        authorsOverlap(book.authors, item.meta.authors)
      );
    });
    item.duplicateOf = match ? { id: match.id, title: match.title } : null;
  } catch {
    item.duplicateOf = null;
  }
  renderWarnings(item);
}

function findBatchDuplicate(item) {
  if (!session) return null;
  const title = normalizeTitle(item.meta.title);
  if (!title) return null;
  return (
    session.items.find(
      (other) => other !== item && other.status !== "done" && normalizeTitle(other.meta.title) === title,
    ) || null
  );
}

/* ------------------------------------------------------------------------- */
/* Provider metadata                                                         */
/* ------------------------------------------------------------------------- */

async function fetchMetadata(item) {
  const button = item.row?.querySelector("[data-fetch]");
  const isbn = normalizeIsbn(item.meta.isbn);
  const title = String(item.meta.title || "").trim();
  if (!isbn && title.length < 2) {
    toast("Add a title or ISBN before fetching metadata.", "info");
    return;
  }

  if (button) button.disabled = true;
  try {
    const payload = isbn
      ? await fetchIsbnMetadata(isbn)
      : await searchMetadata({ title, author: item.meta.authors[0], limit: 8 });
    const results = payload.results || [];
    item.matches = results;
    if (!results.length) {
      toast("No metadata matches were found.", "info");
      renderMatches(item);
      return;
    }
    renderMatches(item);
  } catch (error) {
    toast(error?.message || "Metadata lookup failed.", "error");
  } finally {
    if (button) button.disabled = false;
  }
}

function renderMatches(item) {
  const panel = item.row?.querySelector("[data-matches]");
  if (!panel) return;
  if (!item.matches.length) {
    panel.hidden = true;
    panel.innerHTML = "";
    return;
  }

  panel.hidden = false;
  panel.innerHTML = `
    <div class="up-matches-head">
      <span>Choose a match</span>
      <button type="button" class="icon-button" data-close-matches aria-label="Hide matches">${icon("x", 14)}</button>
    </div>
    ${item.matches
      .map((result, index) => {
        const subtitle = [
          ...(result.authors || []).slice(0, 2),
          result.publishedDate,
          result.publisher,
        ]
          .filter(Boolean)
          .join(" · ");
        return `
          <button type="button" class="up-match" data-match-index="${index}">
            <span class="up-match-cover">
              ${
                result.coverUrl
                  ? `<img src="${escapeHtml(proxiedCoverUrl(result.coverUrl))}" alt="" loading="lazy">`
                  : icon("image", 18)
              }
            </span>
            <span class="up-match-body">
              <span class="up-match-title">${escapeHtml(result.title || "Untitled")}</span>
              <span class="up-match-sub">${escapeHtml(subtitle || "—")}</span>
            </span>
            <span class="badge">${escapeHtml(providerLabel(result.provider))}</span>
          </button>`;
      })
      .join("")}`;

  panel.querySelector("[data-close-matches]")?.addEventListener("click", () => {
    panel.hidden = true;
  });
}

async function applyMatch(item, index) {
  const result = item.matches[index];
  if (!result) return;
  const fields = metadataFieldsFromResult(result);

  const meta = item.meta;
  if (fields.title) meta.title = fields.title;
  meta.subtitle = fields.subtitle || meta.subtitle;
  if (fields.authors.length) meta.authors = fields.authors;
  if (fields.isbn) meta.isbn = fields.isbn;
  meta.publisher = fields.publisher || meta.publisher;
  meta.description = fields.description || meta.description;
  meta.publishedDate = fields.publishedDate || meta.publishedDate;
  meta.language = fields.language || meta.language;
  if (fields.pageCount != null) meta.pageCount = fields.pageCount;
  meta.series = fields.series || meta.series;
  if (fields.seriesIndex != null) meta.seriesIndex = fields.seriesIndex;

  item.providerSource = {
    provider: fields.provider,
    id: fields.providerId ?? null,
  };

  for (const category of (result.categories || []).slice(0, 5)) {
    addTagValue(item, category);
  }

  syncInputs(item);
  const panel = item.row?.querySelector("[data-matches]");
  if (panel) panel.hidden = true;

  if (result.coverUrl) {
    try {
      const cover = await fetchProviderCover(result.coverUrl);
      setCover(item, cover, "provider");
    } catch {
      /* keep whatever cover we already extracted */
    }
  }

  toast("Metadata applied.", "success");
  queueDuplicateCheck(item);
}

/* ------------------------------------------------------------------------- */
/* Upload pipeline                                                           */
/* ------------------------------------------------------------------------- */

async function uploadAll() {
  if (!session || session.uploading) return;
  const ready = session.items.filter(
    (item) =>
      !item.busy &&
      (item.status === "review" || item.status === "error") &&
      String(item.meta.title || "").trim(),
  );
  if (!ready.length) {
    toast("Add a title before uploading.", "info");
    return;
  }

  session.uploading = true;
  session.canceled = false;
  updateFooter();

  await runPool(ready, UPLOAD_CONCURRENCY, (item) => uploadItem(item));

  if (session) {
    session.uploading = false;
    finishBatch();
  }
}

async function uploadItem(item) {
  if (!session || item.busy || session.canceled) return;
  if (!session.items.includes(item)) return;
  const active = session;
  item.busy = true;
  item.status = "uploading";
  item.progress = 0;
  item.error = "";
  item.duplicateOf = null;
  renderStatus(item);
  renderWarnings(item);
  updateFooter();

  const controller = new AbortController();
  item.controller = controller;
  active.controllers.add(controller);

  let bookUploadId = null;
  let coverUploadId = null;

  try {
    const bookPresign = await uploadsApi.presign({
      kind: "book",
      filename: item.file.name,
      contentType: item.contentType,
      size: item.file.size,
      sha256: item.fileHash || undefined,
    });
    bookUploadId = bookPresign.data.uploadId;
    const bookId = bookPresign.data.bookId;
    item.bookUploadId = bookUploadId;
    active.intents.add(bookUploadId);

    let coverPresign = null;
    if (item.cover) {
      try {
        // Covers must reference the bookId allocated by the book presign.
        coverPresign = await uploadsApi.presign({
          kind: "cover",
          bookId,
          filename: coverFilename(item),
          contentType: item.cover.type || "image/jpeg",
          size: item.cover.size,
        });
        coverUploadId = coverPresign.data.uploadId;
        item.coverUploadId = coverUploadId;
        active.intents.add(coverUploadId);
      } catch (error) {
        // A rejected cover should not lose the book itself.
        if (error?.status === 413 || error?.code === "UNSUPPORTED_FORMAT") {
          item.cover = null;
          item.warning = `Cover skipped: ${error.message}`;
          renderWarnings(item);
        } else {
          throw error;
        }
      }
    }

    const bookWeight = coverPresign ? 80 : 92;
    await putToR2(
      bookPresign.data.uploadUrl,
      item.file,
      bookPresign.data.headers,
      controller.signal,
      (fraction) => {
        item.progress = fraction * bookWeight;
        renderProgress(item);
      },
    );

    if (coverPresign) {
      await putToR2(
        coverPresign.data.uploadUrl,
        item.cover,
        coverPresign.data.headers,
        controller.signal,
        (fraction) => {
          item.progress = 80 + fraction * 12;
          renderProgress(item);
        },
      );
    }

    item.progress = 94;
    renderProgress(item);

    const { data } = await booksApi.create(buildCreatePayload(item, bookUploadId, coverUploadId));
    item.createdBookId = data?.id || null;
    active.intents.delete(bookUploadId);
    if (coverUploadId) active.intents.delete(coverUploadId);

    item.status = "done";
    item.progress = 100;
    item.error = "";
    renderStatus(item);
    renderWarnings(item);
  } catch (error) {
    if (error?.name === "AbortError") {
      item.status = "canceled";
      item.error = "";
    } else {
      item.status = "error";
      item.error = error?.message || "Upload failed.";
      if (error?.code === "DUPLICATE_FILE") {
        item.duplicateOf = {
          id: error.details?.existingBookId || null,
          title: "",
        };
        item.error = "A book with this file already exists in your library.";
      }
      // Free any intent that was created but never committed.
      if (bookUploadId) {
        active.intents.delete(bookUploadId);
        uploadsApi.cancel(bookUploadId).catch(() => {});
      }
      if (coverUploadId) {
        active.intents.delete(coverUploadId);
        uploadsApi.cancel(coverUploadId).catch(() => {});
      }
    }
    renderStatus(item);
    renderWarnings(item);
  } finally {
    item.busy = false;
    item.controller = null;
    active.controllers.delete(controller);
    updateFooter();
  }
}

function buildCreatePayload(item, fileUploadId, coverUploadId) {
  const meta = item.meta;
  return {
    fileUploadId,
    coverUploadId: coverUploadId || null,
    title: String(meta.title || "").trim(),
    subtitle: textOrNull(meta.subtitle),
    authors: (meta.authors || []).map((name) => name.trim()).filter(Boolean).slice(0, 50),
    isbn: normalizeIsbn(meta.isbn) || null,
    publisher: textOrNull(meta.publisher),
    description: textOrNull(meta.description),
    publishedDate: textOrNull(meta.publishedDate),
    language: textOrNull(meta.language),
    pageCount: intOrNull(meta.pageCount),
    series: textOrNull(meta.series),
    seriesIndex: floatOrNull(meta.seriesIndex),
    format: item.format,
    contentType: item.contentType,
    originalFilename: item.file.name,
    fileSize: item.file.size,
    fileHash: item.fileHash || null,
    source: item.providerSource
      ? { provider: item.providerSource.provider, id: item.providerSource.id }
      : { provider: "manual" },
    tags: item.tags.slice(0, 50),
    shelfIds: Array.from(item.shelfIds),
    libraryId: item.libraryId || DEFAULT_LIBRARY_ID,
  };
}

function finishBatch() {
  if (!session) return;
  const uploaded = session.items.filter((item) => item.status === "done").length;
  const failed = session.items.filter((item) => item.status === "error").length;

  if (uploaded > 0) {
    window.dispatchEvent(new CustomEvent("library:refresh", { detail: { reason: "upload" } }));
    booksApi
      .tags()
      .then(({ data }) => setTags(Array.isArray(data) ? data : []))
      .catch(() => {});
  }

  if (uploaded && !failed) {
    toast(`${uploaded} book${uploaded === 1 ? "" : "s"} added to the library.`, "success");
  } else if (uploaded && failed) {
    toast(`${uploaded} uploaded · ${failed} failed. Retry the failed items.`, "error");
  } else if (failed) {
    toast("Upload failed. Check the errors and retry.", "error");
  }

  updateFooter();
}

/* ------------------------------------------------------------------------- */
/* Per-item actions                                                          */
/* ------------------------------------------------------------------------- */

async function removeItem(item) {
  if (!session) return;

  if (item.status === "uploading") {
    item.status = "canceled";
    item.controller?.abort();
  }
  if (item.bookUploadId && item.status !== "done") {
    uploadsApi.cancel(item.bookUploadId).catch(() => {});
    session.intents.delete(item.bookUploadId);
  }
  if (item.coverUploadId && item.status !== "done") {
    uploadsApi.cancel(item.coverUploadId).catch(() => {});
    session.intents.delete(item.coverUploadId);
  }

  if (item.coverUrl) URL.revokeObjectURL(item.coverUrl);
  session.items = session.items.filter((other) => other !== item);
  session.extractQueue = session.extractQueue.filter((other) => other !== item);
  session.duplicateQueue = session.duplicateQueue.filter((other) => other !== item);
  item.row?.remove();

  updateEmptyState();
  updateFooter();
}

function updateEmptyState() {
  if (!session) return;
  session.emptyEl.hidden = session.items.length > 0;
}

function updateFooter() {
  if (!session) return;
  const { items, footerNote, uploadButton, addButton } = session;
  const total = items.length;
  const ready = items.filter(
    (item) => (item.status === "review" || item.status === "error") && !item.busy,
  ).length;
  const done = items.filter((item) => item.status === "done").length;

  footerNote.textContent = total
    ? `${total} file${total === 1 ? "" : "s"} · ${done} uploaded · ${ready} ready`
    : "No files yet";

  uploadButton.disabled = ready === 0 || session.uploading;
  uploadButton.innerHTML = `${icon("upload", 16)} ${
    ready ? `Upload ${ready} book${ready === 1 ? "" : "s"}` : "Upload books"
  }`;
  addButton.disabled = total >= MAX_BATCH;
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

function putToR2(url, blob, headers, signal, onProgress) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);
    for (const [key, value] of Object.entries(headers || {})) {
      try {
        xhr.setRequestHeader(key, value);
      } catch {
        /* the presign only signs Content-Type, which is safe to set */
      }
    }
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total);
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`Upload failed (HTTP ${xhr.status}).`));
    });
    xhr.addEventListener("error", () => reject(new Error("Network error during upload.")));
    xhr.addEventListener("abort", () => reject(abortError()));

    const abort = () => xhr.abort();
    signal?.addEventListener("abort", abort, { once: true });
    xhr.addEventListener("loadend", () => signal?.removeEventListener("abort", abort));
    xhr.send(blob);
  });
}

function abortError() {
  const error = new Error("Upload canceled.");
  error.name = "AbortError";
  return error;
}

/** Run `worker` over `items` with a bounded number of concurrent runners. */
async function runPool(items, limit, worker) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor];
      cursor += 1;
      await worker(item);
    }
  });
  await Promise.all(runners);
}

function coverFilename(item) {
  const extension =
    item.cover?.type === "image/png" ? "png" : item.cover?.type === "image/webp" ? "webp" : "jpg";
  const base =
    String(item.meta.title || "cover")
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "cover";
  return `${base}.${extension}`;
}

function baseName(filename) {
  const base = String(filename || "book").replace(/\.[a-z0-9]+$/i, "");
  return base.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim() || "Untitled";
}

function normalizeTitle(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function authorsOverlap(a, b) {
  const left = (a || []).map((name) => normalizeTitle(name));
  const right = (b || []).map((name) => normalizeTitle(name));
  if (!left.length || !right.length) return true;
  return left.some((name) => name && right.includes(name));
}

function textOrNull(value) {
  const trimmed = String(value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

function intOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number.parseInt(String(value), 10);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function floatOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number.parseFloat(String(value));
  return Number.isFinite(number) ? number : null;
}
