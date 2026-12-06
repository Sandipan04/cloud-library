/**
 * duplicates.js — admin duplicate scanner and group merger.
 *
 * Route: `#/duplicates` (gated to admins in `app.js`).
 *
 * The scanner asks the API for duplicate groups in one of three match modes:
 *   strict    — exact file hash (byte-for-byte identical)
 *   balanced  — matching normalized ISBN (same edition)
 *   aggressive — same title and first author (loose matches)
 *
 * Each group is shown as a card with its candidate books side by side. The
 * admin picks the copy to keep, optionally asks for the merged files to be
 * removed from R2 (off by default), then merges or dismisses the group.
 */

import { duplicatesApi } from "./api.js";
import { bindCoverFallbacks } from "./book-cards.js";
import { icon } from "./icons.js";
import { coverFallbackHtml, escapeHtml, formatBytes, toast } from "./ui.js";

const MODES = [
  { key: "strict", label: "Strict", hint: "Exact file hash — byte-for-byte identical files." },
  { key: "balanced", label: "Balanced", hint: "Matching normalized ISBN — the same edition." },
  { key: "aggressive", label: "Aggressive", hint: "Same title and first author — loose matches." },
];

const DEFAULT_MODE = "strict";

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function modeMeta(key) {
  return MODES.find((mode) => mode.key === key) || MODES[0];
}

/** Small helper: find a group card by its data key without CSS-escaping. */
function findGroupEl(scope, key) {
  return (
    Array.from(scope.querySelectorAll("[data-group-key]")).find(
      (node) => node.dataset.groupKey === key,
    ) || null
  );
}

/**
 * Render the duplicate scanner into `container`.
 * @param {HTMLElement} container
 * @returns {{destroy: Function}}
 */
export function renderDuplicates(container) {
  /* ---- State ------------------------------------------------------------ */
  let mode = DEFAULT_MODE;
  let groups = [];
  let loading = false;
  let error = null;
  let seq = 0;
  let destroyed = false;

  const keep = new Map(); // groupKey -> kept book id
  const deleteFiles = new Set(); // groupKeys requesting R2 file deletion

  /* ---- Markup ----------------------------------------------------------- */
  container.innerHTML = `
    <div class="library-page admin-tools-page duplicates-page">
      <div class="library-page-header">
        <div class="page-header-main">
          <div class="page-breadcrumb">Tools</div>
          <h1 class="page-title">Duplicate Scanner <span class="page-count" data-dup-count></span></h1>
          <div class="page-subtitle">Find and merge books that point at the same file or edition.</div>
        </div>
        <div class="page-actions">
          <a class="btn btn--secondary" href="#/metadata-manager">
            ${icon("database", 16)} Metadata Manager
          </a>
          <button type="button" class="btn btn--primary" data-rescan>
            ${icon("refresh", 16)} Rescan
          </button>
        </div>
      </div>

      <div class="dup-modebar">
        <div class="segmented dup-modes" role="group" aria-label="Match mode">
          ${MODES.map(
            (item) => `
            <button type="button" data-mode="${item.key}" aria-pressed="${item.key === mode}">
              ${escapeHtml(item.label)}
            </button>`,
          ).join("")}
        </div>
        <span class="dup-mode-hint" data-mode-hint>${escapeHtml(modeMeta(mode).hint)}</span>
      </div>

      <div class="dup-body" data-dup-body></div>
    </div>`;

  /* ---- Element refs ----------------------------------------------------- */
  const bodyEl = container.querySelector("[data-dup-body]");
  const hintEl = container.querySelector("[data-mode-hint]");
  const countEl = container.querySelector("[data-dup-count]");
  const rescanBtn = container.querySelector("[data-rescan]");
  const modeButtons = Array.from(container.querySelectorAll("[data-mode]"));

  /* ---- Rendering -------------------------------------------------------- */

  function renderCount() {
    countEl.textContent = !loading && groups.length ? `(${groups.length})` : "";
  }

  function skeletonMarkup() {
    const card = `
      <div class="dup-group" aria-hidden="true">
        <div class="dup-group-head">
          <div class="skeleton-line" style="width:120px"></div>
          <div class="skeleton-line skeleton-line--short" style="width:60px"></div>
        </div>
        <div class="dup-books">
          ${Array.from(
            { length: 2 },
            () => `
            <div class="dup-book">
              <div class="dup-cover"><div class="skeleton-cover"></div></div>
              <div class="dup-book-body">
                <div class="skeleton-line" style="width:80%"></div>
                <div class="skeleton-line skeleton-line--short" style="width:50%"></div>
              </div>
            </div>`,
          ).join("")}
        </div>
      </div>`;
    return `<div class="dup-list">${card}${card}</div>`;
  }

  function emptyMarkup() {
    return `
      <div class="empty-state">
        <div class="empty-state-icon">${icon("copy", 24)}</div>
        <div class="empty-state-title">No duplicates found</div>
        <div class="empty-state-desc">
          Nothing matched in <strong>${escapeHtml(modeMeta(mode).label)}</strong> mode.
          Try another mode or rescan after new uploads.
        </div>
      </div>`;
  }

  function errorMarkup() {
    return `
      <div class="error-state">
        <div class="empty-state-title">Couldn’t scan for duplicates</div>
        <div class="empty-state-desc">${escapeHtml(error || "Something went wrong.")}</div>
        <button type="button" class="btn btn--secondary btn--sm" data-retry>
          ${icon("refresh", 14)} Try again
        </button>
      </div>`;
  }

  function bookMarkup(book, groupKey, keptId) {
    const isKept = (keep.get(groupKey) ?? keptId) === book.id;
    const title = book?.title || "Untitled";
    const authors = (book?.authors || []).join(", ") || "Unknown author";
    const format = String(book?.format || "").toUpperCase();
    const coverUrl = book?.coverUrl || "";
    const radioName = `keep-${escapeHtml(groupKey)}`;

    return `
      <div class="dup-book${isKept ? " is-kept" : ""}" data-book-id="${escapeHtml(book.id)}">
        <div class="dup-cover">
          ${coverFallbackHtml(book)}
          ${
            coverUrl
              ? `<img class="dup-cover-img" src="${escapeHtml(coverUrl)}" alt=""
                   loading="lazy" data-cover-id="${escapeHtml(book.id)}">`
              : ""
          }
        </div>
        <div class="dup-book-body">
          <label class="dup-book-top">
            <input type="radio" name="${radioName}" value="${escapeHtml(book.id)}" data-keep
              ${isKept ? "checked" : ""} />
            <span>Keep this one</span>
          </label>
          <div class="dup-title" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
          <div class="dup-authors">${escapeHtml(authors)}</div>
          <div class="dup-meta">${escapeHtml(format)} · ${formatBytes(book?.fileSize)}</div>
        </div>
      </div>`;
  }

  function groupMarkup(group) {
    const books = Array.isArray(group.books) ? group.books : [];
    const groupKey = group.key;
    const keptId = keep.get(groupKey) ?? books[0]?.id;
    const reasons = Array.isArray(group.reasons) ? group.reasons : [];

    return `
      <article class="dup-group" data-group-key="${escapeHtml(groupKey)}">
        <div class="dup-group-head">
          <div class="dup-group-title">
            <span class="badge badge--primary">${plural(books.length, "book")}</span>
            ${
              reasons.length
                ? `<span class="dup-reasons">${reasons
                    .map((reason) => `<span class="chip dup-reason">${escapeHtml(reason)}</span>`)
                    .join("")}</span>`
                : ""
            }
          </div>
        </div>
        <div class="dup-books">
          ${books.map((book) => bookMarkup(book, groupKey, keptId)).join("")}
        </div>
        <div class="dup-controls">
          <label class="checkbox-field">
            <input type="checkbox" data-delete-files
              ${deleteFiles.has(groupKey) ? "checked" : ""} />
            Also delete merged files from R2
          </label>
          <div class="toolbar-spacer"></div>
          <button type="button" class="btn btn--secondary btn--sm" data-dismiss>
            ${icon("x", 14)} Dismiss
          </button>
          <button type="button" class="btn btn--primary btn--sm" data-merge>
            ${icon("check", 14)} Merge group
          </button>
        </div>
      </article>`;
  }

  function renderBody() {
    if (destroyed) return;

    if (loading) {
      bodyEl.innerHTML = skeletonMarkup();
      return;
    }
    if (error) {
      bodyEl.innerHTML = errorMarkup();
      return;
    }
    if (groups.length === 0) {
      bodyEl.innerHTML = emptyMarkup();
      return;
    }

    bodyEl.innerHTML = `<div class="dup-list">${groups.map(groupMarkup).join("")}</div>`;
    bindCoverFallbacks(bodyEl);
  }

  function render() {
    renderCount();
    renderBody();
  }

  /* ---- Loading ---------------------------------------------------------- */

  async function load() {
    const token = ++seq;
    loading = true;
    error = null;
    keep.clear();
    deleteFiles.clear();
    render();

    try {
      const { data } = await duplicatesApi.scan(mode);
      if (destroyed || token !== seq) return;
      groups = Array.isArray(data) ? data : [];
      // Default each group to keeping its first book.
      for (const group of groups) {
        const first = Array.isArray(group.books) ? group.books[0] : null;
        if (group?.key != null && first?.id) keep.set(group.key, first.id);
      }
    } catch (err) {
      if (destroyed || token !== seq) return;
      groups = [];
      error = err?.message || "Scan failed.";
    } finally {
      if (!destroyed && token === seq) {
        loading = false;
        render();
      }
    }
  }

  /* ---- Group actions ---------------------------------------------------- */

  function setGroupBusy(groupKey, busy) {
    const el = findGroupEl(bodyEl, groupKey);
    if (!el) return;
    el.classList.toggle("is-busy", busy);
    el.querySelectorAll("[data-merge], [data-dismiss]").forEach((button) => {
      button.disabled = busy;
    });
  }

  function removeGroupLocally(groupKey) {
    groups = groups.filter((group) => group.key !== groupKey);
    keep.delete(groupKey);
    deleteFiles.delete(groupKey);
    render();
  }

  async function mergeGroup(groupKey) {
    const group = groups.find((item) => item.key === groupKey);
    if (!group) return;
    const books = Array.isArray(group.books) ? group.books : [];
    const keepId = keep.get(groupKey) || books[0]?.id;
    const mergeIds = books.filter((book) => book.id !== keepId).map((book) => book.id);

    if (!keepId) {
      toast("Choose a book to keep.", "error");
      return;
    }
    if (mergeIds.length === 0) {
      toast("Nothing to merge in this group.", "info");
      return;
    }

    setGroupBusy(groupKey, true);
    try {
      const { data } = await duplicatesApi.merge({
        keepId,
        mergeIds,
        deleteFiles: deleteFiles.has(groupKey),
      });
      const mergedCount = Number(data?.mergedCount) || mergeIds.length;
      removeGroupLocally(groupKey);
      toast(`Merged ${plural(mergedCount, "book")}.`, "success");
    } catch (err) {
      toast(err?.message || "Merge failed.", "error");
      setGroupBusy(groupKey, false);
    }
  }

  async function dismissGroup(groupKey) {
    setGroupBusy(groupKey, true);
    try {
      await duplicatesApi.dismiss(groupKey);
      removeGroupLocally(groupKey);
      toast("Group dismissed.", "success");
    } catch (err) {
      toast(err?.message || "Could not dismiss the group.", "error");
      setGroupBusy(groupKey, false);
    }
  }

  /* ---- Events ----------------------------------------------------------- */

  modeButtons.forEach((button) =>
    button.addEventListener("click", () => {
      const next = button.dataset.mode;
      if (!next || next === mode) return;
      mode = next;
      modeButtons.forEach((item) =>
        item.setAttribute("aria-pressed", item.dataset.mode === mode ? "true" : "false"),
      );
      hintEl.textContent = modeMeta(mode).hint;
      load();
    }),
  );

  rescanBtn.addEventListener("click", () => load());

  bodyEl.addEventListener("change", (event) => {
    const radio = event.target.closest("[data-keep]");
    if (radio) {
      const groupEl = radio.closest("[data-group-key]");
      const groupKey = groupEl?.dataset.groupKey;
      if (groupKey == null) return;
      keep.set(groupKey, radio.value);
      groupEl.querySelectorAll(".dup-book").forEach((node) => {
        node.classList.toggle("is-kept", node.dataset.bookId === radio.value);
      });
      return;
    }

    const checkbox = event.target.closest("[data-delete-files]");
    if (checkbox) {
      const groupKey = checkbox.closest("[data-group-key]")?.dataset.groupKey;
      if (groupKey == null) return;
      if (checkbox.checked) deleteFiles.add(groupKey);
      else deleteFiles.delete(groupKey);
    }
  });

  bodyEl.addEventListener("click", (event) => {
    if (event.target.closest("[data-retry]")) {
      load();
      return;
    }

    const mergeBtn = event.target.closest("[data-merge]");
    if (mergeBtn) {
      const groupKey = mergeBtn.closest("[data-group-key]")?.dataset.groupKey;
      if (groupKey != null) mergeGroup(groupKey);
      return;
    }

    const dismissBtn = event.target.closest("[data-dismiss]");
    if (dismissBtn) {
      const groupKey = dismissBtn.closest("[data-group-key]")?.dataset.groupKey;
      if (groupKey != null) dismissGroup(groupKey);
    }
  });

  /* ---- Initial load ----------------------------------------------------- */
  load();

  return {
    destroy() {
      destroyed = true;
      seq += 1;
    },
  };
}
