/**
 * sidebar.js — Contents / Thumbnails / Bookmarks / Annotations panels.
 *
 * Renders into the markup from `reader.html` and delegates every mutating
 * action back to the shell through the `actions` callbacks. Thumbnails are
 * virtualised with IntersectionObserver and rendered lazily by the adapter.
 */

import { icon } from "../icons.js";
import { escapeHtml, formatDate, qs, qsa } from "../ui.js";

const TABS = ["contents", "thumbnails", "bookmarks", "annotations"];
const MIN_WIDTH = 240;
const MAX_WIDTH = 420;

function clampWidth(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 300;
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(number)));
}

function annotationColor(annotation) {
  const color = annotation?.color;
  if (typeof color === "string" && /^(#|rgb|hsl|oklch|color\()/i.test(color.trim())) {
    return color.trim();
  }
  const palette = {
    yellow: "rgba(242, 201, 76, 0.55)",
    green: "rgba(86, 196, 132, 0.5)",
    blue: "rgba(96, 165, 250, 0.5)",
    pink: "rgba(244, 114, 182, 0.5)",
    purple: "rgba(167, 139, 250, 0.5)",
  };
  return palette[String(color || "").toLowerCase()] || "var(--reader-highlight)";
}

/**
 * @param {object} options
 * @param {HTMLElement} options.root        the `.reader` element
 * @param {HTMLElement} options.sidebarEl   the `<aside>` sidebar
 * @param {HTMLElement} [options.scrimEl]
 * @param {object} [options.prefs]
 * @param {object} [options.actions]
 */
export function createSidebar({ root, sidebarEl, scrimEl, prefs = {}, actions = {} } = {}) {
  if (!root || !sidebarEl) throw new Error("createSidebar requires root and sidebar elements.");

  const controller = new AbortController();
  const { signal } = controller;
  const mobileQuery = window.matchMedia("(max-width: 900px)");

  const tabs = qsa("[data-tab]", sidebarEl);
  const panels = qsa("[data-panel]", sidebarEl);
  const panelsScroller = qs(".reader-panels", sidebarEl);
  const resizeEl = qs("[data-sidebar-resize]", sidebarEl);
  const toggleButton = qs("[data-sidebar-toggle]", root);

  const tocEl = qs("[data-toc]", sidebarEl);
  const tocEmpty = qs("[data-toc-empty]", sidebarEl);
  const thumbsEl = qs("[data-thumbs]", sidebarEl);
  const thumbsEmpty = qs("[data-thumbs-empty]", sidebarEl);
  const bookmarksEl = qs("[data-bookmarks]", sidebarEl);
  const bookmarksEmpty = qs("[data-bookmarks-empty]", sidebarEl);
  const annotationsEl = qs("[data-annotations]", sidebarEl);
  const annotationsEmpty = qs("[data-annotations-empty]", sidebarEl);

  let activeTab = TABS.includes(prefs.sidebarTab) ? prefs.sidebarTab : "contents";
  let currentPage = 1;
  let currentWidth = clampWidth(prefs.sidebarWidth);

  let toc = [];
  let thumbnails = [];
  let bookmarks = [];
  let annotations = [];

  let thumbObserver = null;

  /* ---- Sidebar visibility ---------------------------------------------- */

  function isOpen() {
    return !root.classList.contains("is-sidebar-collapsed");
  }

  function syncScrim() {
    if (!scrimEl) return;
    const mobile = mobileQuery.matches;
    scrimEl.hidden = !mobile || !isOpen();
  }

  function syncToggle() {
    if (!toggleButton) return;
    toggleButton.setAttribute("aria-expanded", isOpen() ? "true" : "false");
    toggleButton.classList.toggle("is-active", isOpen());
  }

  function open() {
    root.classList.remove("is-sidebar-collapsed");
    syncToggle();
    syncScrim();
    actions.onOpenChange?.(true);
  }

  function close() {
    root.classList.add("is-sidebar-collapsed");
    syncToggle();
    syncScrim();
    actions.onOpenChange?.(false);
  }

  function toggle() {
    if (isOpen()) close();
    else open();
  }

  /* ---- Width ------------------------------------------------------------ */

  function applyWidth(value) {
    currentWidth = clampWidth(value);
    root.style.setProperty("--reader-sidebar-current", `${currentWidth}px`);
  }

  function setWidth(value) {
    applyWidth(value);
    actions.onWidthChange?.(currentWidth);
  }

  function getWidth() {
    return currentWidth;
  }

  /* ---- Tabs ------------------------------------------------------------- */

  function setActiveTab(tab, { focus = false, emit = true } = {}) {
    if (!TABS.includes(tab)) return;
    activeTab = tab;

    for (const button of tabs) {
      const selected = button.dataset.tab === tab;
      button.setAttribute("aria-selected", selected ? "true" : "false");
      button.tabIndex = selected ? 0 : -1;
      if (selected && focus) button.focus();
    }
    for (const panel of panels) {
      panel.classList.toggle("is-active", panel.dataset.panel === tab);
    }

    if (tab === "thumbnails") {
      // Hidden panels do not intersect; re-observe now that the grid is visible.
      window.requestAnimationFrame(() => observeThumbs());
    }
    if (emit) actions.onTabChange?.(tab);
  }

  function getActiveTab() {
    return activeTab;
  }

  qs("[data-tablist]", sidebarEl)?.addEventListener(
    "click",
    (event) => {
      const button = event.target.closest("[data-tab]");
      if (!button) return;
      setActiveTab(button.dataset.tab);
    },
    { signal },
  );

  qs("[data-tablist]", sidebarEl)?.addEventListener(
    "keydown",
    (event) => {
      const index = tabs.findIndex((tab) => tab === document.activeElement);
      if (index < 0) return;
      let next = -1;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % tabs.length;
      else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      else return;
      event.preventDefault();
      setActiveTab(tabs[next].dataset.tab, { focus: true });
    },
    { signal },
  );

  /* ---- Resize handle ---------------------------------------------------- */

  let resizing = false;
  let resizeStartX = 0;
  let resizeStartWidth = 0;

  resizeEl?.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 0) return;
      resizing = true;
      resizeStartX = event.clientX;
      resizeStartWidth = currentWidth;
      try {
        resizeEl.setPointerCapture(event.pointerId);
      } catch {
        /* pointer capture is optional */
      }
      event.preventDefault();
    },
    { signal },
  );

  window.addEventListener(
    "pointermove",
    (event) => {
      if (!resizing) return;
      applyWidth(resizeStartWidth + (event.clientX - resizeStartX));
    },
    { signal },
  );

  window.addEventListener(
    "pointerup",
    () => {
      if (!resizing) return;
      resizing = false;
      actions.onWidthChange?.(currentWidth);
    },
    { signal },
  );

  resizeEl?.addEventListener(
    "keydown",
    (event) => {
      let next = null;
      if (event.key === "ArrowLeft") next = currentWidth - 10;
      else if (event.key === "ArrowRight") next = currentWidth + 10;
      else if (event.key === "Home") next = MIN_WIDTH;
      else if (event.key === "End") next = MAX_WIDTH;
      if (next == null) return;
      event.preventDefault();
      setWidth(next);
    },
    { signal },
  );

  /* ---- Contents --------------------------------------------------------- */

  function renderToc() {
    if (!tocEl) return;
    if (!toc.length) {
      tocEl.innerHTML = "";
      if (tocEmpty) tocEmpty.hidden = false;
      return;
    }
    if (tocEmpty) tocEmpty.hidden = true;

    tocEl.innerHTML = toc
      .map((item, index) => {
        const page = Number.isFinite(item.page) ? item.page : null;
        const location = item.location ?? (page != null ? String(page) : "");
        const indent = 8 + (item.level || 0) * 12;
        return `<li class="reader-toc-entry" style="display:block">
          <button type="button" class="reader-toc-item" data-index="${index}"
            data-page="${page ?? ""}" data-location="${escapeHtml(location)}"
            style="padding-left:${indent}px" title="${escapeHtml(item.label)}">${escapeHtml(item.label)}</button>
        </li>`;
      })
      .join("");

    updateCurrentToc();
  }

  function updateCurrentToc() {
    if (!tocEl) return;
    let activeIndex = -1;
    toc.forEach((item, index) => {
      if (Number.isFinite(item.page) && item.page <= currentPage) activeIndex = index;
    });
    for (const button of tocEl.querySelectorAll(".reader-toc-item")) {
      button.classList.toggle("is-current", Number(button.dataset.index) === activeIndex);
    }
  }

  tocEl?.addEventListener(
    "click",
    (event) => {
      const button = event.target.closest("[data-location], [data-page]");
      if (!button) return;
      const page = button.dataset.page ? Number(button.dataset.page) : null;
      const location = button.dataset.location;
      actions.jumpTo?.(Number.isFinite(page) && page != null ? page : location);
    },
    { signal },
  );

  function setToc(list) {
    toc = Array.isArray(list) ? list : [];
    renderToc();
  }

  /* ---- Thumbnails ------------------------------------------------------- */

  function renderThumbnails() {
    if (!thumbsEl) return;
    if (!thumbnails.length) {
      thumbsEl.innerHTML = "";
      if (thumbsEmpty) thumbsEmpty.hidden = false;
      return;
    }
    if (thumbsEmpty) thumbsEmpty.hidden = true;

    thumbsEl.innerHTML = thumbnails
      .map((thumb) => {
        const aspect = Number(thumb.aspect) || 0.72;
        return `<button type="button" class="reader-thumb" data-page="${thumb.page}"
          title="Page ${thumb.page}" aria-label="Go to page ${thumb.page}">
          <span class="reader-thumb-frame" style="--thumb-aspect:${aspect}">
            <span class="reader-thumb-placeholder">${thumb.page}</span>
          </span>
          <span class="reader-thumb-num">${thumb.page}</span>
        </button>`;
      })
      .join("");

    observeThumbs();
    updateCurrentThumb();
  }

  function observeThumbs() {
    if (thumbObserver) {
      thumbObserver.disconnect();
      thumbObserver = null;
    }
    if (!thumbsEl || typeof IntersectionObserver !== "function") return;

    thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) loadThumb(entry.target);
        }
      },
      { root: panelsScroller || null, rootMargin: "300px 0px" },
    );

    for (const element of thumbsEl.querySelectorAll(".reader-thumb")) {
      thumbObserver.observe(element);
    }
  }

  function loadThumb(element) {
    if (!element || element.dataset.loaded === "1" || element.dataset.loading === "1") return;
    const page = Number(element.dataset.page);
    const entry = thumbnails.find((thumb) => thumb.page === page);
    if (!entry || typeof entry.render !== "function") return;

    element.dataset.loading = "1";
    Promise.resolve()
      .then(() => entry.render())
      .then((url) => {
        element.dataset.loading = "0";
        if (!url || !element.isConnected) return;
        const frame = element.querySelector(".reader-thumb-frame");
        if (!frame) return;
        const img = document.createElement("img");
        img.src = url;
        img.alt = `Page ${page}`;
        img.loading = "lazy";
        img.decoding = "async";
        frame.replaceChildren(img);
        element.dataset.loaded = "1";
      })
      .catch(() => {
        element.dataset.loading = "0";
      });
  }

  function updateCurrentThumb() {
    if (!thumbsEl) return;
    for (const element of thumbsEl.querySelectorAll(".reader-thumb")) {
      element.classList.toggle("is-current", Number(element.dataset.page) === currentPage);
    }
  }

  thumbsEl?.addEventListener(
    "click",
    (event) => {
      const button = event.target.closest(".reader-thumb");
      if (!button) return;
      actions.jumpTo?.(Number(button.dataset.page));
    },
    { signal },
  );

  function setThumbnails(list) {
    thumbnails = Array.isArray(list) ? list : [];
    renderThumbnails();
  }

  /* ---- Bookmarks -------------------------------------------------------- */

  function renderBookmarks() {
    if (!bookmarksEl) return;
    if (!bookmarks.length) {
      bookmarksEl.innerHTML = "";
      if (bookmarksEmpty) bookmarksEmpty.hidden = false;
      return;
    }
    if (bookmarksEmpty) bookmarksEmpty.hidden = true;

    bookmarksEl.innerHTML = bookmarks
      .map((bookmark) => {
        const pageLabel = Number.isFinite(bookmark.page) ? `Page ${bookmark.page}` : "Bookmark";
        const label = bookmark.label || pageLabel;
        return `<li class="reader-list-item" data-id="${escapeHtml(bookmark.id)}">
          <button type="button" class="reader-list-main" data-jump>
            <span class="reader-list-title">${escapeHtml(label)}</span>
            <span class="reader-list-meta">${escapeHtml(pageLabel)} · ${escapeHtml(formatDate(bookmark.createdAt))}</span>
          </button>
          <div class="reader-list-actions">
            <button type="button" class="icon-button" data-rename title="Rename bookmark" aria-label="Rename bookmark">${icon("pencil", 14)}</button>
            <button type="button" class="icon-button" data-delete title="Delete bookmark" aria-label="Delete bookmark">${icon("trash", 14)}</button>
          </div>
        </li>`;
      })
      .join("");
  }

  function beginRename(item, bookmark) {
    const title = item.querySelector(".reader-list-title");
    if (!title) return;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "reader-inline-input";
    input.value = bookmark.label || "";
    input.setAttribute("aria-label", "Bookmark label");
    title.replaceWith(input);
    input.focus();
    input.select();

    let settled = false;
    const commit = () => {
      if (settled) return;
      settled = true;
      const value = input.value.trim();
      if (value && value !== (bookmark.label || "")) actions.renameBookmark?.(bookmark.id, value);
      else renderBookmarks();
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      renderBookmarks();
    };

    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      }
    });
    input.addEventListener("blur", commit);
  }

  bookmarksEl?.addEventListener(
    "click",
    (event) => {
      const item = event.target.closest("[data-id]");
      if (!item) return;
      const bookmark = bookmarks.find((entry) => entry.id === item.dataset.id);
      if (!bookmark) return;

      if (event.target.closest("[data-delete]")) {
        actions.deleteBookmark?.(bookmark.id);
        return;
      }
      if (event.target.closest("[data-rename]")) {
        beginRename(item, bookmark);
        return;
      }
      if (event.target.closest("[data-jump]")) {
        actions.jumpTo?.(bookmark.page ?? bookmark.location);
      }
    },
    { signal },
  );

  function setBookmarks(list) {
    bookmarks = Array.isArray(list) ? list : [];
    renderBookmarks();
  }

  /* ---- Annotations ------------------------------------------------------ */

  function renderAnnotations() {
    if (!annotationsEl) return;
    if (!annotations.length) {
      annotationsEl.innerHTML = "";
      if (annotationsEmpty) annotationsEmpty.hidden = false;
      return;
    }
    if (annotationsEmpty) annotationsEmpty.hidden = true;

    annotationsEl.innerHTML = annotations
      .map((annotation) => {
        const typeLabel = annotation.type === "note" ? "Note" : "Highlight";
        const pageLabel = Number.isFinite(annotation.page) ? `Page ${annotation.page}` : "";
        const excerpt = annotation.selectedText || annotation.note || "";
        const noteLine =
          annotation.selectedText && annotation.note
            ? `<span class="reader-list-meta">${escapeHtml(annotation.note)}</span>`
            : "";
        return `<li class="reader-list-item" data-id="${escapeHtml(annotation.id)}">
          <span class="reader-annotation-swatch" style="background:${annotationColor(annotation)}"></span>
          <button type="button" class="reader-list-main" data-jump>
            <span class="reader-list-title">${escapeHtml(typeLabel)}${pageLabel ? ` · ${escapeHtml(pageLabel)}` : ""}</span>
            ${excerpt ? `<span class="reader-list-excerpt">${escapeHtml(excerpt)}</span>` : ""}
            ${noteLine}
          </button>
          <div class="reader-list-actions">
            <button type="button" class="icon-button" data-edit title="Edit note" aria-label="Edit note">${icon("pencil", 14)}</button>
            <button type="button" class="icon-button" data-delete title="Delete annotation" aria-label="Delete annotation">${icon("trash", 14)}</button>
          </div>
        </li>`;
      })
      .join("");
  }

  function beginEditNote(item, annotation) {
    const excerpt = item.querySelector(".reader-list-excerpt") || item.querySelector(".reader-list-meta");
    const textarea = document.createElement("textarea");
    textarea.className = "reader-inline-textarea";
    textarea.value = annotation.note || "";
    textarea.setAttribute("aria-label", "Annotation note");
    if (excerpt) excerpt.replaceWith(textarea);
    else item.querySelector(".reader-list-main")?.appendChild(textarea);
    textarea.focus();

    let settled = false;
    const commit = () => {
      if (settled) return;
      settled = true;
      actions.editAnnotation?.(annotation.id, textarea.value.trim());
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      renderAnnotations();
    };

    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        commit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      }
    });
    textarea.addEventListener("blur", commit);
  }

  annotationsEl?.addEventListener(
    "click",
    (event) => {
      const item = event.target.closest("[data-id]");
      if (!item) return;
      const annotation = annotations.find((entry) => entry.id === item.dataset.id);
      if (!annotation) return;

      if (event.target.closest("[data-delete]")) {
        actions.deleteAnnotation?.(annotation.id);
        return;
      }
      if (event.target.closest("[data-edit]")) {
        beginEditNote(item, annotation);
        return;
      }
      if (event.target.closest("[data-jump]")) {
        actions.jumpAnnotation?.(annotation.id);
      }
    },
    { signal },
  );

  function setAnnotations(list) {
    annotations = Array.isArray(list) ? list : [];
    renderAnnotations();
  }

  /* ---- Shared state ----------------------------------------------------- */

  function setCurrentPage(page) {
    const number = Number(page);
    if (!Number.isFinite(number)) return;
    currentPage = Math.max(1, Math.round(number));
    updateCurrentToc();
    updateCurrentThumb();
  }

  /* ---- Scrim / toggle wiring ------------------------------------------- */

  scrimEl?.addEventListener("click", () => close(), { signal });
  toggleButton?.addEventListener("click", () => toggle(), { signal });
  mobileQuery.addEventListener("change", syncScrim, { signal });

  /* ---- Initial state ---------------------------------------------------- */

  applyWidth(currentWidth);
  setActiveTab(activeTab, { emit: false });
  syncToggle();
  syncScrim();

  return {
    setToc,
    setThumbnails,
    setBookmarks,
    setAnnotations,
    setCurrentPage,
    setActiveTab,
    getActiveTab,
    open,
    close,
    toggle,
    isOpen,
    setWidth,
    getWidth,
    destroy() {
      controller.abort();
      if (thumbObserver) {
        thumbObserver.disconnect();
        thumbObserver = null;
      }
    },
  };
}
