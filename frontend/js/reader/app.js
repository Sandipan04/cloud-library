/**
 * app.js — Okular-style reader shell.
 *
 * Boots `reader.html?<id>`: loads the book + its inline download URL, reading
 * progress, bookmarks, annotations and preferences in parallel, mounts the
 * format adapter (PDF today; EPUB/CBZ hook points for Slice 4B), and wires the
 * sidebar, keyboard shortcuts and progress sync together.
 *
 * The shell is deliberately format-agnostic — everything that touches pages,
 * zoom or text selection goes through the `BaseReaderAdapter` contract in
 * `adapter.js`, so Slice 4B only needs to register new adapters.
 */

import { api, booksApi, settingsApi, ApiError, UNAUTHORIZED_EVENT } from "../api.js";
import { createAdapter, hasAdapter } from "./adapter.js";
// Registers the PDF adapter as a side-effect of import.
import "./adapter-pdf.js";
import { createSidebar } from "./sidebar.js";
import { createShortcuts, SHORTCUT_HELP } from "./shortcuts.js";
import { ProgressSync, deviceLabel } from "./sync.js";
import { ReadingSessionTracker } from "./session-tracker.js";
import {
  debounce,
  downloadBook,
  escapeHtml,
  formatBytes,
  openCardMenu,
  openModal,
  qs,
  qsa,
  requestSlice3b,
  toast,
} from "../ui.js";
import { icon } from "../icons.js";
import { initShare } from "../share.js";

/* ------------------------------------------------------------------------- */
/* Constants                                                                 */
/* ------------------------------------------------------------------------- */

const SETTINGS_KEY = "cloud-library:reader-settings";
const THEME_ORDER = ["light", "sepia", "dark"];
const MOBILE_QUERY = "(max-width: 900px)";
const ZOOM_FACTOR = 1.25;

/** Mirror of the server's `DEFAULT_READER_SETTINGS` (worker/src/lib/settings.ts). */
const DEFAULT_SETTINGS = {
  theme: "light",
  fontSize: 100,
  lineHeight: 1.6,
  fontFamily: "publisher",
  pageFlow: "paginated",
  spread: "auto",
  zoom: 1,
  fitMode: "width",
  sidebarTab: "contents",
  sidebarWidth: 300,
  sidebarOpen: true,
};

/**
 * Slice 4B adapters. Each module self-registers its format on import; we only
 * attempt the import when that format actually needs it, so PDF books never
 * pull in the EPUB/CBZ engines.
 */
const OPTIONAL_ADAPTER_LOADERS = {
  epub: () => import("./adapter-epub.js"),
  cbz: () => import("./adapter-cbz.js"),
};

/* ------------------------------------------------------------------------- */
/* Module state                                                              */
/* ------------------------------------------------------------------------- */

let root = null;
let loadingEl = null;
let loadingTextEl = null;
let errorPanel = null;
let errorTextEl = null;

let book = null;
let settings = { ...DEFAULT_SETTINGS };
let adapter = null;
let sidebar = null;
let sync = null;
let sessionTracker = null;
let shortcuts = null;

let bookmarks = [];
let annotations = [];
let toc = [];
let currentPage = 1;
let sidebarReady = false;

// True until the persisted reading position has been applied, so the initial
// "page 1" settle never overwrites real progress on the server.
let restoring = true;

let searchHits = [];
let searchIndex = -1;
let searchTimer = 0;
let searchToken = 0;

const els = {};

/* ------------------------------------------------------------------------- */
/* Small helpers                                                             */
/* ------------------------------------------------------------------------- */

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function hydrateIcons(scope = document) {
  for (const node of qsa("[data-icon]", scope)) {
    if (node.dataset.iconHydrated === "true") continue;
    const name = node.dataset.icon;
    const size = Number(node.dataset.iconSize) || 18;
    node.innerHTML = icon(name, size);
    node.dataset.iconHydrated = "true";
  }
}

function isMobile() {
  return Boolean(window.matchMedia?.(MOBILE_QUERY).matches);
}

/* ------------------------------------------------------------------------- */
/* Reader settings                                                           */
/* ------------------------------------------------------------------------- */

function readStoredSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredSettings(value) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(value));
  } catch {
    /* localStorage can be unavailable; settings simply won't persist. */
  }
}

function sanitizeSettings(input = {}) {
  const pick = (allowed, value, fallback) =>
    allowed.includes(value) ? value : fallback;
  return {
    theme: pick(["light", "sepia", "dark"], input.theme, DEFAULT_SETTINGS.theme),
    fontSize: clamp(Number(input.fontSize) || DEFAULT_SETTINGS.fontSize, 50, 300),
    lineHeight: clamp(Number(input.lineHeight) || DEFAULT_SETTINGS.lineHeight, 1, 3),
    fontFamily: pick(
      ["publisher", "serif", "sans", "dyslexic"],
      input.fontFamily,
      DEFAULT_SETTINGS.fontFamily,
    ),
    pageFlow: pick(["paginated", "scrolled"], input.pageFlow, DEFAULT_SETTINGS.pageFlow),
    spread: pick(["auto", "single", "double"], input.spread, DEFAULT_SETTINGS.spread),
    zoom: clamp(Number(input.zoom) || DEFAULT_SETTINGS.zoom, 0.25, 5),
    fitMode: pick(["width", "page", "none"], input.fitMode, DEFAULT_SETTINGS.fitMode),
    sidebarTab: pick(
      ["contents", "thumbnails", "bookmarks", "annotations"],
      input.sidebarTab,
      DEFAULT_SETTINGS.sidebarTab,
    ),
    sidebarWidth: clamp(
      Number(input.sidebarWidth) || DEFAULT_SETTINGS.sidebarWidth,
      240,
      420,
    ),
    sidebarOpen: input.sidebarOpen !== false,
  };
}

/** Local preferences win; server settings are the fallback for new devices. */
function resolveSettings(serverReader) {
  const server = serverReader && typeof serverReader === "object" ? serverReader : {};
  return sanitizeSettings({
    ...DEFAULT_SETTINGS,
    ...server,
    ...readStoredSettings(),
  });
}

/** Debounced server write; local storage is updated synchronously. */
const persistSettingsRemote = debounce(() => {
  settingsApi.patch({ reader: settings }).catch(() => {
    /* Offline / guest reads are fine — the next open falls back to local. */
  });
}, 900);

function saveSettings(patch = {}) {
  settings = sanitizeSettings({ ...settings, ...patch });
  writeStoredSettings(settings);
  persistSettingsRemote();
}

function typographyFromSettings() {
  return {
    fontSize: settings.fontSize,
    lineHeight: settings.lineHeight,
    fontFamily: settings.fontFamily,
  };
}

/* ------------------------------------------------------------------------- */
/* Theme + typography UI                                                     */
/* ------------------------------------------------------------------------- */

function applyReaderTheme() {
  if (!root) return;
  root.dataset.readerTheme = settings.theme;
  // Shared components (modals, menus) key off `.dark`; mirror only for dark.
  document.documentElement.classList.toggle("dark", settings.theme === "dark");
  adapter?.setTheme(settings.theme);

  const themeIcon = qs("[data-theme-toggle] [data-icon]");
  if (themeIcon) {
    themeIcon.innerHTML = icon(settings.theme === "dark" ? "moon" : "sun", 16);
  }
  els.themeToggle?.setAttribute("title", `Theme: ${settings.theme} (Shift+T)`);
}

function cycleTheme() {
  const index = THEME_ORDER.indexOf(settings.theme);
  const next = THEME_ORDER[(index + 1) % THEME_ORDER.length];
  settings = sanitizeSettings({ ...settings, theme: next });
  applyReaderTheme();
  saveSettings({ theme: next });
  toast(`Theme: ${next}`, "info", 1400);
}

function syncTypographyInputs() {
  if (els.fontRange) els.fontRange.value = String(settings.fontSize);
  if (els.fontValue) els.fontValue.textContent = `${Math.round(settings.fontSize)}%`;
  if (els.lineRange) els.lineRange.value = String(settings.lineHeight);
  if (els.lineValue) els.lineValue.textContent = Number(settings.lineHeight).toFixed(1);
  if (els.fontFamily) els.fontFamily.value = settings.fontFamily;
}

function applyTypography() {
  adapter?.setTypography(typographyFromSettings());
}

function onTypographyInput() {
  settings = sanitizeSettings({
    ...settings,
    fontSize: Number(els.fontRange?.value) || settings.fontSize,
    lineHeight: Number(els.lineRange?.value) || settings.lineHeight,
    fontFamily: els.fontFamily?.value || settings.fontFamily,
  });
  syncTypographyInputs();
  applyTypography();
  saveSettings({
    fontSize: settings.fontSize,
    lineHeight: settings.lineHeight,
    fontFamily: settings.fontFamily,
  });
}

function resetTypography() {
  settings = sanitizeSettings({
    ...settings,
    fontSize: DEFAULT_SETTINGS.fontSize,
    lineHeight: DEFAULT_SETTINGS.lineHeight,
    fontFamily: DEFAULT_SETTINGS.fontFamily,
  });
  syncTypographyInputs();
  applyTypography();
  saveSettings({
    fontSize: settings.fontSize,
    lineHeight: settings.lineHeight,
    fontFamily: settings.fontFamily,
  });
}

function toggleTypePopover(force) {
  const open = typeof force === "boolean" ? force : els.typePopover.hidden;
  els.typePopover.hidden = !open;
  els.typeToggle?.setAttribute("aria-expanded", open ? "true" : "false");
}

/* ------------------------------------------------------------------------- */
/* Sidebar wiring                                                            */
/* ------------------------------------------------------------------------- */

function closeMobileSidebar() {
  if (isMobile()) sidebar?.close();
}

function updateBookmarkButton(page) {
  const active = bookmarks.some(
    (entry) => Number(entry.page) === Number(page) || entry.location === String(page),
  );
  els.addBookmark?.classList.toggle("is-active", active);
  els.addBookmark?.setAttribute("aria-pressed", active ? "true" : "false");
}

function createReaderSidebar() {
  sidebar = createSidebar({
    root,
    sidebarEl: els.sidebar,
    scrimEl: els.scrim,
    prefs: {
      sidebarTab: settings.sidebarTab,
      sidebarWidth: settings.sidebarWidth,
    },
    actions: {
      onOpenChange: (open) => {
        // Ignore the automatic close on mobile boot so it doesn't overwrite the
        // stored desktop preference.
        if (sidebarReady) saveSettings({ sidebarOpen: open });
      },
      onWidthChange: (width) => saveSettings({ sidebarWidth: width }),
      onTabChange: (tab) => saveSettings({ sidebarTab: tab }),
      jumpTo: (target) => {
        adapter?.goTo(target);
        closeMobileSidebar();
      },
      renameBookmark,
      deleteBookmark,
      editAnnotation,
      deleteAnnotation,
      jumpAnnotation: (id) => {
        adapter?.flashAnnotation(id);
        closeMobileSidebar();
      },
    },
  });

  if (!settings.sidebarOpen || isMobile()) sidebar.close();
  sidebarReady = true;
}

/* ------------------------------------------------------------------------- */
/* Bookmarks + annotations                                                   */
/* ------------------------------------------------------------------------- */

function normalizeBookmarks(list) {
  return Array.isArray(list) ? list.filter(Boolean) : [];
}

function normalizeAnnotations(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(Boolean)
    .map((entry) => ({
      ...entry,
      rects: Array.isArray(entry.rects) ? entry.rects : [],
    }));
}

function bookmarksAt(page) {
  return bookmarks.find(
    (entry) => Number(entry.page) === Number(page) || entry.location === String(page),
  );
}

async function refreshBookmarks(bookId) {
  try {
    const { data } = await api.get(`/books/${encodeURIComponent(bookId)}/bookmarks`);
    bookmarks = normalizeBookmarks(data);
    sidebar?.setBookmarks(bookmarks);
    updateBookmarkButton(currentPage);
  } catch {
    /* Non-fatal: keep the in-memory list. */
  }
}

async function toggleBookmark() {
  if (!book || !adapter) return;
  const location = adapter.getLocation();
  const page = location.page;
  if (page == null) {
    toast("Bookmarks aren’t available for this format yet.", "info");
    return;
  }

  const existing = bookmarksAt(page);
  try {
    if (existing) {
      await api.delete(`/bookmarks/${encodeURIComponent(existing.id)}`);
      bookmarks = bookmarks.filter((entry) => entry.id !== existing.id);
      sidebar?.setBookmarks(bookmarks);
      updateBookmarkButton(page);
      toast("Bookmark removed.", "success");
      return;
    }

    const { data } = await api.post(`/books/${encodeURIComponent(book.id)}/bookmarks`, {
      location: String(page),
      locationType: "page",
      page,
      label: `Page ${page}`,
    });
    bookmarks = [...bookmarks, data];
    sidebar?.setBookmarks(bookmarks);
    updateBookmarkButton(page);
    toast("Bookmark added.", "success");
  } catch (error) {
    if (error?.status === 409 || error?.code === "BOOKMARK_EXISTS") {
      await refreshBookmarks(book.id);
      toast("A bookmark already exists on this page.", "info");
    } else {
      toast(error?.message || "Couldn’t update the bookmark.", "error");
    }
  }
}

async function renameBookmark(id, label) {
  try {
    const { data } = await api.patch(`/bookmarks/${encodeURIComponent(id)}`, { label });
    bookmarks = bookmarks.map((entry) => (entry.id === id ? { ...entry, ...data } : entry));
    sidebar?.setBookmarks(bookmarks);
  } catch (error) {
    toast(error?.message || "Couldn’t rename the bookmark.", "error");
  }
}

async function deleteBookmark(id) {
  try {
    await api.delete(`/bookmarks/${encodeURIComponent(id)}`);
    bookmarks = bookmarks.filter((entry) => entry.id !== id);
    sidebar?.setBookmarks(bookmarks);
    updateBookmarkButton(currentPage);
  } catch (error) {
    toast(error?.message || "Couldn’t delete the bookmark.", "error");
  }
}

async function createAnnotation(payload) {
  if (!book) return;
  try {
    const { data } = await api.post(
      `/books/${encodeURIComponent(book.id)}/annotations`,
      payload,
    );
    annotations = normalizeAnnotations([...annotations, data]);
    sidebar?.setAnnotations(annotations);
    adapter?.setAnnotations(annotations);
  } catch (error) {
    toast(error?.message || "Couldn’t save the annotation.", "error");
  }
}

/**
 * Resolve a selection into the fields annotations persist. PDF selections
 * carry a numeric `page`; EPUB selections carry a CFI instead (and no page),
 * while CBZ has no text selection at all. Keeping this in one place stops the
 * two call sites from drifting apart.
 */
function annotationTarget(selection = {}) {
  const current = adapter?.getLocation?.() || {};
  const isCfi = selection.locationType === "cfi" || current.locationType === "cfi";
  const page = Number.isFinite(selection.page)
    ? selection.page
    : Number.isFinite(current.page)
      ? current.page
      : null;

  let location = "";
  if (selection.location != null && selection.location !== "") {
    location = String(selection.location);
  } else if (isCfi) {
    location = current.location ? String(current.location) : "";
  } else if (page != null) {
    location = String(page);
  }

  // A CFI position has no meaningful page number, so never fabricate one.
  return { location, locationType: isCfi ? "cfi" : "page", page: isCfi ? null : page };
}

function addHighlight() {
  const selection = adapter?.getSelection?.();
  if (!selection) {
    toast("Select some text to highlight first.", "info");
    return;
  }
  const target = annotationTarget(selection);
  if (!target.location) {
    toast("Highlights aren’t available for this format yet.", "info");
    return;
  }
  createAnnotation({
    type: "highlight",
    location: target.location,
    locationType: target.locationType,
    page: target.page,
    selectedText: selection.text,
    color: "yellow",
    rects: selection.rects || [],
  });
}

function addNote() {
  const selection = adapter?.getSelection?.() || null;
  const target = annotationTarget(selection || {});
  if (!target.location) {
    toast("Notes aren’t available for this format yet.", "info");
    return;
  }

  const where = target.page != null ? `page ${target.page}` : "this position";
  const content = document.createElement("div");
  content.innerHTML = `
    <label class="reader-type-label" for="reader-note-input" style="display:block;margin-bottom:6px">Note for ${where}</label>
    <textarea id="reader-note-input" class="reader-inline-textarea" rows="5"
      style="width:100%;resize:vertical" placeholder="Write your note…"></textarea>`;

  const modal = openModal({
    title: "Add note",
    subtitle: selection?.text
      ? `Selected: “${selection.text.slice(0, 80)}”`
      : where.charAt(0).toUpperCase() + where.slice(1),
    content,
    footer: `<button class="btn btn--secondary" type="button" data-cancel>Cancel</button>
      <button class="btn btn--primary" type="button" data-save>Save note</button>`,
  });

  const textarea = modal.body.querySelector("#reader-note-input");
  const close = () => modal.close();

  modal.footer.querySelector("[data-cancel]")?.addEventListener("click", close);
  modal.footer.querySelector("[data-save]")?.addEventListener("click", async () => {
    const note = textarea.value.trim();
    if (!note) {
      textarea.focus();
      return;
    }
    close();
    await createAnnotation({
      type: "note",
      location: target.location,
      locationType: target.locationType,
      page: target.page,
      selectedText: selection?.text || null,
      note,
      color: "yellow",
      rects: selection?.rects || [],
    });
  });
}

async function editAnnotation(id, note) {
  try {
    const { data } = await api.patch(`/annotations/${encodeURIComponent(id)}`, { note });
    annotations = annotations.map((entry) =>
      entry.id === id ? normalizeAnnotations([{ ...entry, ...data }])[0] : entry,
    );
    sidebar?.setAnnotations(annotations);
    adapter?.setAnnotations(annotations);
  } catch (error) {
    toast(error?.message || "Couldn’t update the note.", "error");
  }
}

async function deleteAnnotation(id) {
  try {
    await api.delete(`/annotations/${encodeURIComponent(id)}`);
    annotations = annotations.filter((entry) => entry.id !== id);
    sidebar?.setAnnotations(annotations);
    adapter?.setAnnotations(annotations);
  } catch (error) {
    toast(error?.message || "Couldn’t delete the annotation.", "error");
  }
}

/* ------------------------------------------------------------------------- */
/* Location / zoom / status bar                                              */
/* ------------------------------------------------------------------------- */

function renderZoom(percent, fitMode) {
  if (!els.zoomLabel) return;
  els.zoomLabel.textContent = `${percent}%`;
  const fit = fitMode || settings.fitMode;
  els.fitWidth?.classList.toggle("is-active", fit === "width");
  els.fitPage?.classList.toggle("is-active", fit === "page");
  els.fitWidth?.setAttribute("aria-pressed", fit === "width" ? "true" : "false");
  els.fitPage?.setAttribute("aria-pressed", fit === "page" ? "true" : "false");
}

function applyLocation(location = adapter?.getLocation?.() || {}) {
  if (!els.progressFill) return;
  const total = adapter?.getPageCount?.() || 0;
  currentPage = Number(location.page) || 1;
  const percentage = clamp(Number(location.percentage) || 0, 0, 100);

  els.progressFill.style.width = `${percentage}%`;
  els.progressLabel.textContent = `${Math.round(percentage)}%`;
  els.progressBar.setAttribute("aria-valuenow", String(Math.round(percentage)));

  if (els.pageTotal) els.pageTotal.textContent = total ? String(total) : "—";
  els.statusPage.textContent =
    total && location.page ? `${location.page} / ${total}` : "— / —";

  if (els.pageInput && document.activeElement !== els.pageInput) {
    els.pageInput.value = location.page ? String(location.page) : "1";
  }

  sidebar?.setCurrentPage(currentPage);
  updateBookmarkButton(currentPage);

  if (!restoring && (location.page != null || location.location)) {
    sync?.capture(location);
  }
}

function setSyncState(state) {
  if (!els.sync) return;
  els.sync.dataset.state = state;
  const labels = { idle: "", saving: "Saving…", saved: "Saved", offline: "Offline" };
  els.sync.textContent = labels[state] || "";
}

function updateFullscreenIcon() {
  const active = Boolean(document.fullscreenElement);
  const node = qs("[data-fullscreen] [data-icon]");
  if (node) node.innerHTML = icon(active ? "minimize" : "maximize", 16);
  els.fullscreen?.classList.toggle("is-active", active);
}

async function toggleFullscreen() {
  try {
    if (!document.fullscreenElement) await document.documentElement.requestFullscreen?.();
    else await document.exitFullscreen?.();
  } catch {
    /* Browsers may reject fullscreen without a gesture; ignore. */
  }
}

/* ------------------------------------------------------------------------- */
/* Adapter events                                                            */
/* ------------------------------------------------------------------------- */

function onPageChange(event) {
  applyLocation(event.detail);
}

function onRelocate(event) {
  applyLocation(event.detail);
}

function onSettled(event) {
  applyLocation(event.detail);
}

function onZoom(event) {
  const detail = event.detail || {};
  const percent = Number(detail.percent) || 100;
  const fitMode = detail.fitMode || settings.fitMode;
  renderZoom(percent, fitMode);
  saveSettings({ fitMode, zoom: clamp(percent / 100, 0.25, 5) });
}

function onAdapterError(event) {
  const message = event.detail?.message || "The document failed to load.";
  toast(message, "error");
}

/* ------------------------------------------------------------------------- */
/* Navigation helpers                                                        */
/* ------------------------------------------------------------------------- */

function fitMode(mode) {
  adapter?.setZoom(mode, 1);
}

function resetZoom() {
  const mode = settings.fitMode === "none" ? "none" : settings.fitMode;
  adapter?.setZoom(mode, 1);
}

function focusPageInput() {
  els.pageInput?.focus();
  els.pageInput?.select();
}

function commitPageInput() {
  if (!adapter) return;
  const total = adapter.getPageCount?.() || 0;
  const page = Number.parseInt(els.pageInput.value, 10);
  if (!Number.isFinite(page) || page < 1 || (total && page > total)) {
    applyLocation(adapter.getLocation());
    return;
  }
  adapter.goTo(page);
}

function jumpChapter(direction) {
  if (!adapter) return;
  if (!toc.length) {
    toast("This document has no chapters.", "info");
    return;
  }
  const total = adapter.getPageCount?.() || currentPage;
  if (direction > 0) {
    const next = toc.find((entry) => Number(entry.page) > currentPage);
    adapter.goTo(next ? next.page : total);
  } else {
    const previous = [...toc].reverse().find((entry) => Number(entry.page) < currentPage);
    adapter.goTo(previous ? previous.page : 1);
  }
}

/* ------------------------------------------------------------------------- */
/* In-document search                                                        */
/* ------------------------------------------------------------------------- */

function updateSearchCount() {
  if (!els.searchCount) return;
  if (!searchHits.length) {
    els.searchCount.textContent = "";
    return;
  }
  els.searchCount.textContent = `${searchIndex + 1} / ${searchHits.length}`;
}

function goToSearchHit(index) {
  const hit = searchHits[index];
  if (!hit) return;
  adapter?.goTo(hit.page ?? hit.location);
  updateSearchCount();
}

function stepSearch(direction) {
  if (!searchHits.length) return;
  searchIndex = (searchIndex + direction + searchHits.length) % searchHits.length;
  goToSearchHit(searchIndex);
}

function scheduleSearch() {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => runSearch(els.searchInput.value), 260);
}

async function runSearch(raw) {
  const token = (searchToken += 1);
  const query = String(raw || "").trim();

  if (!query) {
    searchHits = [];
    searchIndex = -1;
    updateSearchCount();
    adapter?.cancelSearch?.();
    return;
  }

  let results = [];
  try {
    results = (await adapter?.search(query)) || [];
  } catch {
    results = [];
  }
  if (token !== searchToken) return;

  searchHits = Array.isArray(results) ? results : [];
  searchIndex = searchHits.length ? 0 : -1;
  if (searchIndex >= 0) {
    updateSearchCount();
    goToSearchHit(0);
  } else if (els.searchCount) {
    els.searchCount.textContent = "No matches";
  }
}

function openSearch() {
  if (!els.searchBar) return;
  els.searchBar.hidden = false;
  els.searchToggle?.classList.add("is-active");
  els.searchInput.focus();
  els.searchInput.select();
}

function closeSearch() {
  if (!els.searchBar) return;
  els.searchBar.hidden = true;
  els.searchToggle?.classList.remove("is-active");
  els.searchInput.value = "";
  els.searchCount.textContent = "";
  searchHits = [];
  searchIndex = -1;
  searchToken += 1;
  adapter?.cancelSearch?.();
  els.scroll?.focus({ preventScroll: true });
}

/* ------------------------------------------------------------------------- */
/* Overflow menu + help                                                      */
/* ------------------------------------------------------------------------- */

function openOverflow() {
  openCardMenu(els.overflow, [
    { label: "Share", icon: "share", onSelect: shareBook },
    { label: "Download", icon: "download", onSelect: () => book && downloadBook(book) },
    { divider: true },
    { label: "Keyboard shortcuts", icon: "keyboard", onSelect: openHelp },
    { divider: true },
    { label: "Back to library", icon: "logOut", onSelect: () => location.assign("index.html#/") },
  ]);
}

function openHelp() {
  const rows = SHORTCUT_HELP.map(
    ([label, keys]) => `
      <div style="display:flex;justify-content:space-between;gap:16px;padding:5px 0;font-size:13px;border-bottom:1px solid rgb(0 0 0 / 6%)">
        <span>${escapeHtml(label)}</span>
        <kbd style="font-family:ui-monospace,monospace;font-size:12px;white-space:nowrap">${escapeHtml(keys)}</kbd>
      </div>`,
  ).join("");
  openModal({ title: "Keyboard shortcuts", subtitle: "Reader controls", content: rows });
}

function shareBook() {
  if (!book) return;
  requestSlice3b("share", { bookIds: [book.id] });
}

/* ------------------------------------------------------------------------- */
/* Progress sync                                                             */
/* ------------------------------------------------------------------------- */

function createSync(bookId) {
  sync = new ProgressSync({
    bookId,
    device: deviceLabel(),
    onStatus: setSyncState,
    onAdopt: (progress) => {
      if (progress?.page != null) adapter?.goTo(progress.page);
    },
    onRemote: (progress) => {
      // Only adopt remote positions while this tab is in the background, so a
      // second tab can't yank the reader out from under an active reader.
      if (document.hidden && progress?.page != null) adapter?.goTo(progress.page);
    },
  });
}

async function restoreProgress(progressResponse) {
  if (!sync) return;
  const serverProgress = progressResponse?.data ?? book?.progress ?? null;
  let restored = null;
  try {
    restored = await sync.restore(serverProgress);
  } catch {
    restored = null;
  }
  const target = restored?.page ?? (restored?.location != null ? restored.location : null);
  if (target != null && target !== "") {
    await adapter?.goTo(target);
  }
}

/* ------------------------------------------------------------------------- */
/* Toolbar / controls wiring                                                 */
/* ------------------------------------------------------------------------- */

function wireControls() {
  els.prev?.addEventListener("click", () => adapter?.prev());
  els.next?.addEventListener("click", () => adapter?.next());

  els.zoomOut?.addEventListener("click", () => adapter?.zoomBy(1 / ZOOM_FACTOR));
  els.zoomIn?.addEventListener("click", () => adapter?.zoomBy(ZOOM_FACTOR));
  els.zoomLabel?.addEventListener("click", resetZoom);
  els.fitWidth?.addEventListener("click", () => fitMode("width"));
  els.fitPage?.addEventListener("click", () => fitMode("page"));

  els.searchToggle?.addEventListener("click", () => {
    if (els.searchBar.hidden) openSearch();
    else closeSearch();
  });
  els.searchPrev?.addEventListener("click", () => stepSearch(-1));
  els.searchNext?.addEventListener("click", () => stepSearch(1));
  els.searchClose?.addEventListener("click", closeSearch);
  els.searchInput?.addEventListener("input", scheduleSearch);
  els.searchInput?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    stepSearch(event.shiftKey ? -1 : 1);
  });

  els.pageInput?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    els.pageInput.blur();
  });
  els.pageInput?.addEventListener("blur", commitPageInput);
  els.pageInput?.addEventListener("focus", () => els.pageInput.select());

  els.addBookmark?.addEventListener("click", toggleBookmark);
  els.share?.addEventListener("click", shareBook);
  els.download?.addEventListener("click", () => book && downloadBook(book));
  els.overflow?.addEventListener("click", openOverflow);

  els.themeToggle?.addEventListener("click", cycleTheme);
  els.typeToggle?.addEventListener("click", () => toggleTypePopover());
  els.fontRange?.addEventListener("input", onTypographyInput);
  els.lineRange?.addEventListener("input", onTypographyInput);
  els.fontFamily?.addEventListener("change", onTypographyInput);
  els.typeReset?.addEventListener("click", resetTypography);
  els.fullscreen?.addEventListener("click", toggleFullscreen);

  document.addEventListener("pointerdown", (event) => {
    if (els.typePopover.hidden) return;
    if (els.typePopover.contains(event.target) || els.typeToggle?.contains(event.target)) return;
    toggleTypePopover(false);
  });

  document.addEventListener("fullscreenchange", updateFullscreenIcon);
}

function handleEscape() {
  if (!els.typePopover.hidden) {
    toggleTypePopover(false);
    return;
  }
  if (!els.searchBar.hidden) closeSearch();
}

function wireShortcuts() {
  shortcuts = createShortcuts({
    onNext: () => adapter?.next(),
    onPrev: () => adapter?.prev(),
    onFirst: () => adapter?.goTo(1),
    onLast: () => adapter?.goTo(adapter.getPageCount?.() || 1),
    onNextChapter: () => jumpChapter(1),
    onPrevChapter: () => jumpChapter(-1),
    onGoTo: focusPageInput,
    onZoomIn: () => adapter?.zoomBy(ZOOM_FACTOR),
    onZoomOut: () => adapter?.zoomBy(1 / ZOOM_FACTOR),
    onZoomReset: resetZoom,
    onFitWidth: () => fitMode("width"),
    onFitPage: () => fitMode("page"),
    onToggleSidebar: () => sidebar?.toggle(),
    onTab: (tab) => {
      sidebar?.open();
      sidebar?.setActiveTab(tab);
    },
    onToggleBookmark: toggleBookmark,
    onHighlight: addHighlight,
    onNote: addNote,
    onSearch: openSearch,
    onSave: () => {
      sync?.flushNow();
      sessionTracker?.flushNow();
      toast("Progress saved.", "success", 1600);
    },
    onToggleTheme: cycleTheme,
    onEscape: handleEscape,
    onHelp: openHelp,
    onFullscreen: toggleFullscreen,
  });
}

/* ------------------------------------------------------------------------- */
/* DOM cache + fatal states                                                  */
/* ------------------------------------------------------------------------- */

function cacheElements() {
  els.scroll = qs("[data-scroll]");
  els.viewport = qs("[data-viewport]");
  els.sidebar = qs("[data-sidebar]");
  els.scrim = qs("[data-sidebar-scrim]");

  els.title = qs("[data-title]");
  els.author = qs("[data-author]");

  els.prev = qs("[data-prev]");
  els.next = qs("[data-next]");
  els.pageInput = qs("[data-page-input]");
  els.pageTotal = qs("[data-page-total]");

  els.zoomOut = qs("[data-zoom-out]");
  els.zoomIn = qs("[data-zoom-in]");
  els.zoomLabel = qs("[data-zoom-label]");
  els.fitWidth = qs("[data-fit-width]");
  els.fitPage = qs("[data-fit-page]");

  els.searchToggle = qs("[data-search-toggle]");
  els.addBookmark = qs("[data-add-bookmark]");
  els.share = qs("[data-share]");
  els.download = qs("[data-download]");
  els.overflow = qs("[data-overflow]");

  els.searchBar = qs("[data-search-bar]");
  els.searchInput = qs("[data-search-input]");
  els.searchCount = qs("[data-search-count]");
  els.searchPrev = qs("[data-search-prev]");
  els.searchNext = qs("[data-search-next]");
  els.searchClose = qs("[data-search-close]");

  els.formatSize = qs("[data-format-size]");
  els.progressBar = qs("[data-progress-bar]");
  els.progressFill = qs("[data-progress-fill]");
  els.progressLabel = qs("[data-progress-label]");
  els.statusPage = qs("[data-status-page]");
  els.sync = qs("[data-sync]");

  els.themeToggle = qs("[data-theme-toggle]");
  els.typeToggle = qs("[data-type-toggle]");
  els.typePopover = qs("[data-type-popover]");
  els.fontRange = qs("[data-font-size]");
  els.fontValue = qs("[data-font-size-value]");
  els.lineRange = qs("[data-line-height]");
  els.lineValue = qs("[data-line-height-value]");
  els.fontFamily = qs("[data-font-family]");
  els.typeReset = qs("[data-type-reset]");
  els.fullscreen = qs("[data-fullscreen]");
}

function showFatal(message) {
  if (loadingEl) loadingEl.hidden = true;
  if (errorPanel) errorPanel.hidden = false;
  if (errorTextEl) {
    errorTextEl.textContent = message || "Something went wrong while opening this book.";
  }
}

function handleFatalError(error) {
  if (error instanceof ApiError && error.status === 401) {
    redirectToLibrary();
    return;
  }
  showFatal(error?.message);
}

function redirectToLibrary() {
  if (!location.hash.startsWith("#/")) location.replace("index.html#/");
}

/* ------------------------------------------------------------------------- */
/* Optional (Slice 4B) adapters                                              */
/* ------------------------------------------------------------------------- */

async function mountOptionalAdapter(format) {
  const key = String(format || "").toLowerCase();
  if (hasAdapter(key)) return;
  const loader = OPTIONAL_ADAPTER_LOADERS[key];
  if (!loader) return;
  try {
    await loader();
  } catch {
    /* Adapter not shipped yet — fall through to the UnsupportedAdapter. */
  }
}

/* ------------------------------------------------------------------------- */
/* Boot                                                                      */
/* ------------------------------------------------------------------------- */

async function start() {
  const bookId = new URLSearchParams(location.search).get("id") || "";
  if (!bookId) {
    showFatal("No book was specified. Return to the library and choose a book.");
    return;
  }

  const encoded = encodeURIComponent(bookId);
  const [bookRes, downloadRes, progressRes, bookmarksRes, annotationsRes, settingsRes] =
    await Promise.all([
      booksApi.detail(bookId),
      booksApi.download(bookId, "inline"),
      api.get(`/books/${encoded}/progress`).catch(() => null),
      api.get(`/books/${encoded}/bookmarks`).catch(() => null),
      api.get(`/books/${encoded}/annotations`).catch(() => null),
      settingsApi.get().catch(() => null),
    ]);

  book = bookRes?.data;
  if (!book) throw new ApiError(404, "NOT_FOUND", "This book could not be found.");

  const download = downloadRes?.data;
  if (!download?.url) throw new Error("The book file is unavailable right now.");

  bookmarks = normalizeBookmarks(bookmarksRes?.data);
  annotations = normalizeAnnotations(annotationsRes?.data);
  settings = resolveSettings(settingsRes?.data?.reader);

  // Header + document title.
  if (loadingTextEl) loadingTextEl.textContent = `Opening ${book.title || "book"}…`;
  if (els.title) {
    els.title.textContent = book.title || "Untitled";
    els.title.title = book.title || "";
  }
  if (els.author) els.author.textContent = (book.authors || []).join(", ");
  document.title = `${book.title || "Reader"} — Cloud Library`;
  if (els.formatSize) {
    const format = String(book.format || "book").toUpperCase();
    els.formatSize.textContent = `${format} · ${formatBytes(book.fileSize)}`;
  }

  applyReaderTheme();
  syncTypographyInputs();
  wireControls();
  createReaderSidebar();
  createSync(bookId);

  // Track active reading time while this tab is visible.
  sessionTracker = new ReadingSessionTracker({ bookId });
  sessionTracker.start();

  wireShortcuts();

  await mountOptionalAdapter(book.format);

  adapter = createAdapter(book.format, { book, notify: toast });
  adapter.configure({
    fitMode: settings.fitMode,
    zoom: settings.zoom,
    theme: settings.theme,
    typography: typographyFromSettings(),
    pageFlow: settings.pageFlow,
    spread: settings.spread,
  });
  adapter.addEventListener("pagechange", onPageChange);
  adapter.addEventListener("relocate", onRelocate);
  adapter.addEventListener("settled", onSettled);
  adapter.addEventListener("zoom", onZoom);
  adapter.addEventListener("error", onAdapterError);

  await adapter.open(els.scroll, { url: download.url });

  // The document is mounted — reveal it before the slower sidebar work.
  if (loadingEl) loadingEl.hidden = true;
  renderZoom(adapter.getZoomPercent?.() || 100, settings.fitMode);
  applyLocation(adapter.getLocation());

  toc = adapter.getToc?.() || [];
  sidebar?.setToc(toc);
  sidebar?.setBookmarks(bookmarks);
  sidebar?.setAnnotations(annotations);
  adapter.setAnnotations?.(annotations);

  // Apply the persisted reading position, then allow progress capture.
  try {
    await restoreProgress(progressRes);
  } finally {
    restoring = false;
  }
  applyLocation(adapter.getLocation());

  // Thumbnails are built lazily by the sidebar observer; don't block the shell.
  Promise.resolve()
    .then(() => adapter.getThumbnails?.())
    .then((thumbnails) => {
      if (Array.isArray(thumbnails)) sidebar?.setThumbnails(thumbnails);
    })
    .catch(() => {});
}

function init() {
  root = qs("[data-reader]");
  loadingEl = qs("[data-loading]");
  loadingTextEl = qs("[data-loading-text]");
  errorPanel = qs("[data-error]");
  errorTextEl = qs("[data-error-text]");

  hydrateIcons();
  cacheElements();

  qs("[data-error-retry]")?.addEventListener("click", () => location.reload());
  window.addEventListener(UNAUTHORIZED_EVENT, redirectToLibrary);
  initShare();

  start().catch(handleFatalError);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}
