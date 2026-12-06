/**
 * adapter-epub.js — the EPUB reader engine (SPEC §8.2, Slice 4B).
 *
 * Wraps <foliate-view> (foliate-js) behind the format-agnostic ReaderAdapter
 * contract:
 *   - paginated or scrolled reflowable layout driven by `pageFlow`;
 *   - single/double column spreads driven by `spread`;
 *   - CFI (EPUB Canonical Fragment Identifier) locations for progress sync;
 *   - table of contents, in-document search, theme + typography overrides;
 *   - CFI-based highlight painting through foliate's annotation overlay;
 *   - iframe `keydown` forwarding so the shell's global shortcuts keep working
 *     while reading text inside the book.
 *
 * foliate-js is loaded lazily by `vendor.js`; the book file is fetched once and
 * handed to foliate as a `File` (needed for `size`/`slice` probes).
 */

import { BaseReaderAdapter, registerAdapter } from "./adapter.js";
import { loadFoliate } from "../vendor.js";

const SETTLE_DELAY = 250;
const MAX_SEARCH_HITS = 300;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;
const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * MIME types that trigger an extension's HTML/XML injection when a `Blob` is
 * constructed with them. These are exactly the types foliate-js hands to
 * `new Blob(...)` while loading XHTML chapters, SVG assets and encryption.xml.
 */
const XML_MIME_TYPES = new Set([
  "application/xhtml+xml",
  "application/xml",
  "text/xml",
  "image/svg+xml",
]);

/** Used when an extension rejects the real XHTML type but the chapter still renders. */
const HTML_FALLBACK_TYPE = "text/html; charset=utf-8";

/** Reading-theme palette, mirroring the chrome tokens in reader.css. */
const THEMES = {
  light: { page: "#ffffff", bg: "#e8e6e1", text: "#2f2b26" },
  sepia: { page: "#fbf3df", bg: "#f4ecd8", text: "#4a3b22" },
  dark: { page: "#3a3d42", bg: "#2b2d31", text: "#e6e6e8" },
};

const ACCENT = "#6c5ce7";
const SELECTION_FILL = "rgba(108, 92, 231, 0.28)";

/** Named highlight colours stored on annotations → CSS fill for the overlay. */
const HIGHLIGHT_COLORS = {
  yellow: "rgba(242, 201, 76, 0.42)",
  green: "rgba(105, 200, 132, 0.40)",
  blue: "rgba(96, 165, 250, 0.40)",
  pink: "rgba(244, 114, 182, 0.38)",
  purple: "rgba(167, 139, 250, 0.40)",
};

/** Typography presets; `publisher` deliberately leaves the book's own fonts. */
const FONT_STACKS = {
  serif: 'Georgia, "Iowan Old Style", serif',
  sans: 'system-ui, -apple-system, "Segoe UI", sans-serif',
  dyslexic: '"OpenDyslexic", "Comic Sans MS", "Comic Neue", sans-serif',
};

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function isCfi(value) {
  return typeof value === "string" && /^epubcfi\(/i.test(value.trim());
}

function readBlobType(options) {
  if (typeof options === "string") return options;
  return typeof options?.type === "string" ? options.type : "";
}

/** Strip parameters (`; charset=…`) and casing so MIME comparisons are reliable. */
function baseMime(type) {
  return String(type || "").split(";")[0].trim().toLowerCase();
}

function isXmlMime(type) {
  return XML_MIME_TYPES.has(baseMime(type));
}

/**
 * Build a `Blob` without ever handing an XML/XHTML MIME type to the `Blob`
 * constructor.
 *
 * Privacy/VPN/location-spoofing extensions wrap `window.Blob` in a proxy whose
 * `construct` trap injects markup via `insertAdjacentHTML` whenever it sees an
 * XML/XHTML type. That crashes foliate-js's `Loader.createURL` with
 * `SyntaxError: … The provided markup is invalid XML`. Creating a typeless blob
 * first makes the trap skip the injection, then `slice()` stamps the real MIME
 * type natively on the Blob prototype (no proxied constructor call).
 *
 * @param {BlobPart[]} parts
 * @param {string} [type]
 * @returns {Blob}
 */
function createSafeBlob(parts = [], type = "") {
  const mime = baseMime(type);
  if (!XML_MIME_TYPES.has(mime)) return new Blob(parts, type ? { type } : undefined);

  try {
    const raw = new Blob(parts);
    return raw.slice(0, raw.size, type);
  } catch (error) {
    // Some extensions sniff the *content* and still throw a SyntaxError. For
    // XHTML we retry as HTML so the chapter renders instead of failing to load.
    if (mime === "application/xhtml+xml") {
      try {
        return new Blob(parts, { type: HTML_FALLBACK_TYPE });
      } catch {
        /* fall through to the original failure */
      }
    }
    throw error;
  }
}

let blobWrapperInstalled = false;

/**
 * Install a reader-page-only `window.Blob` wrapper that routes XML/XHTML blobs
 * through `createSafeBlob` and passes every other construction straight to the
 * original `Blob`. foliate-js is loaded from a CDN (not vendored), so this is
 * where its `Loader.createURL` blob creation gets protected.
 */
function installSafeBlobFactory() {
  if (blobWrapperInstalled || typeof window === "undefined") return;
  if (typeof window.Blob !== "function") return;

  const NativeBlob = window.Blob;

  function SafeBlob(parts, options) {
    const type = readBlobType(options);
    if (isXmlMime(type)) return createSafeBlob(parts, type);
    if (options === undefined) return new NativeBlob(parts);
    return new NativeBlob(parts, options);
  }

  SafeBlob.prototype = NativeBlob.prototype;
  Object.setPrototypeOf(SafeBlob, NativeBlob);
  try {
    window.Blob = SafeBlob;
    blobWrapperInstalled = true;
  } catch (error) {
    console.error("[epub] could not install the safe Blob factory", error);
  }
}

export class EpubReaderAdapter extends BaseReaderAdapter {
  constructor(context) {
    super(context);

    this.view = null;
    this.container = null;
    this.activeDoc = null;
    this._previousOverflow = "";
    this._ready = false;

    this.fitMode = "width";
    this.zoom = 1;
    this.theme = "light";
    this.typography = null;
    this.pageFlow = "paginated";
    this.spread = "auto";

    this.fraction = 0;
    this.cfi = "";
    this.toc = [];
    this.annotations = [];

    this.searchToken = 0;
    this.settleTimer = 0;
    this._styles = "";
    // True while `open()` mounts + positions the book, so layout settling does
    // not overwrite page 1 (or a restored position) with transient relocates.
    this._initialising = false;

    this._painted = new Set();
    this._annotationToken = 0;
    this._boundDocs = new WeakSet();
    this._keyHandler = null;
    this._bound = {};
  }

  /* ----------------------------------------------------------------------- */
  /* Configuration                                                           */
  /* ----------------------------------------------------------------------- */

  configure(prefs = {}) {
    if (["width", "page", "none"].includes(prefs.fitMode)) this.fitMode = prefs.fitMode;
    if (Number.isFinite(prefs.zoom)) this.zoom = clamp(prefs.zoom, MIN_ZOOM, MAX_ZOOM);
    if (prefs.theme) this.theme = prefs.theme;
    if (prefs.typography) this.typography = prefs.typography;
    if (prefs.pageFlow === "paginated" || prefs.pageFlow === "scrolled") {
      this.pageFlow = prefs.pageFlow;
    }
    if (["auto", "single", "double"].includes(prefs.spread)) this.spread = prefs.spread;
  }

  /* ----------------------------------------------------------------------- */
  /* Lifecycle                                                               */
  /* ----------------------------------------------------------------------- */

  async open(container, source = {}) {
    if (!container) throw new Error("A reader container is required.");
    if (!source?.url) throw new Error("A document URL is required.");

    this.container = container;
    this.container.innerHTML = "";
    this._previousOverflow = this.container.style.overflow;
    this.container.style.overflow = "hidden";
    this.container.setAttribute("data-epub-container", "");

    // Guard `Blob` before the EPUB engine starts turning chapters into XHTML
    // object URLs (extensions that hook `Blob` would otherwise crash it).
    installSafeBlobFactory();

    await loadFoliate();
    if (this.destroyed) return;

    const response = await fetch(source.url);
    if (!response.ok) {
      throw new Error(`The book file could not be downloaded (HTTP ${response.status}).`);
    }
    const blob = await response.blob();
    if (this.destroyed) return;

    const file = new File([blob], this._fileName(), { type: "application/epub+zip" });

    const view = document.createElement("foliate-view");
    view.className = "foliate-view";
    view.style.display = "block";
    view.style.width = "100%";
    view.style.height = "100%";
    this.container.appendChild(view);
    this.view = view;
    this._bindViewEvents();

    try {
      await view.open(file);
    } catch (error) {
      const reason = error?.message ? ` (${error.message})` : "";
      throw new Error(`This EPUB could not be opened${reason}.`);
    }
    if (this.destroyed) return;

    this._applyLayout();
    this._applyStyles();

    this.toc = this._buildToc();

    this._initialising = true;
    try {
      // `showTextStart: true` made foliate jump to the `bodymatter`/`text`
      // landmark (the first chapter), not page 1. Always mount at the very
      // beginning; the shell applies saved progress afterwards via `goTo()`.
      await view.init({ showTextStart: false });
      if (this.destroyed) return;
      await this._ensureFirstPage();
      if (this.destroyed) return;
      // foliate's own location after positioning is the authoritative page 1.
      this._loadCurrentPosition();
    } finally {
      this._initialising = false;
    }
    if (this.destroyed) return;

    this._ready = true;
    this._reapplyAnnotations();

    this.emit("ready", {
      pageCount: 0,
      format: "epub",
      toc: this.toc,
      title: this.book?.title || "",
    });
    this._armSettle();
  }

  _fileName() {
    const raw = String(this.book?.title || "book").replace(/[^\w.-]+/g, " ").trim();
    return `${raw.slice(0, 60) || "book"}.epub`;
  }

  /* ----------------------------------------------------------------------- */
  /* Layout + styles                                                         */
  /* ----------------------------------------------------------------------- */

  _applyLayout() {
    const renderer = this.view?.renderer;
    if (!renderer) return;
    const flow = this.pageFlow === "scrolled" ? "scrolled" : "paginated";
    renderer.setAttribute("flow", flow);
    // `single` forces one column; `auto`/`double` let foliate use its own
    // portrait/landscape responsive spread rules.
    renderer.setAttribute("max-column-count", this.spread === "single" ? "1" : "2");
  }

  _applyStyles() {
    const renderer = this.view?.renderer;
    if (!renderer || typeof renderer.setStyles !== "function") return;

    const theme = THEMES[this.theme] || THEMES.light;
    const typo = this.typography || {};
    const fontSize = clamp(Number(typo.fontSize) || 100, 50, 300);
    const lineHeight = clamp(Number(typo.lineHeight) || 1.6, 1, 3);
    const family = FONT_STACKS[typo.fontFamily] || "";
    // Typography size and reader zoom both scale the text.
    const effective = Math.round(fontSize * this.zoom);

    this._styles = [
      `html { background: ${theme.bg} !important; }`,
      `body {
        background: ${theme.page} !important;
        color: ${theme.text} !important;
        line-height: ${lineHeight} !important;
        font-size: ${effective}% !important;
        ${family ? `font-family: ${family} !important;` : ""}
      }`,
      `a { color: ${ACCENT} !important; }`,
      `::selection { background: ${SELECTION_FILL}; }`,
      `img, video, svg { max-width: 100%; }`,
    ].join("\n");

    try {
      renderer.setStyles(this._styles);
    } catch (error) {
      console.error("[epub] could not apply styles", error);
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Events                                                                  */
  /* ----------------------------------------------------------------------- */

  _bindViewEvents() {
    if (!this.view) return;
    this._bound.relocate = (event) => this._onRelocate(event.detail);
    this._bound.load = (event) => this._onLoad(event.detail);
    this._bound.drawAnnotation = (event) => this._onDrawAnnotation(event.detail);
    this.view.addEventListener("relocate", this._bound.relocate);
    this.view.addEventListener("load", this._bound.load);
    this.view.addEventListener("draw-annotation", this._bound.drawAnnotation);
  }

  _unbindViewEvents() {
    if (!this.view || !this._bound.relocate) return;
    this.view.removeEventListener("relocate", this._bound.relocate);
    this.view.removeEventListener("load", this._bound.load);
    this.view.removeEventListener("draw-annotation", this._bound.drawAnnotation);
    this._bound = {};
  }

  _onRelocate(detail) {
    if (this.destroyed || !detail) return;
    // Ignore relocates emitted while `open()` is still laying out the first
    // section: they would otherwise record a transient position before the
    // reader (or restored CFI) decides where the book actually starts.
    if (this._initialising) return;
    if (typeof detail.fraction === "number" && Number.isFinite(detail.fraction)) {
      this.fraction = clamp(detail.fraction, 0, 1);
    }
    if (detail.cfi) this.cfi = detail.cfi;
    // foliate emits relocate continuously while scrolling; debounce the shell
    // update and progress sync the same way the PDF adapter does.
    this._armSettle();
  }

  _onLoad({ doc } = {}) {
    if (this.destroyed || !doc) return;
    this.activeDoc = doc;
    if (!this._keyHandler) this._keyHandler = (event) => this._forwardKey(event);
    if (!this._boundDocs.has(doc)) {
      this._boundDocs.add(doc);
      doc.addEventListener("keydown", this._keyHandler, true);
    }
    if (this._ready) this._reapplyAnnotations();
  }

  /**
   * Copy a key press from the book iframe onto the host document so the global
   * shortcut handler (`shortcuts.js`) sees it. The forward only suppresses the
   * original event when the host handler actually handled it.
   */
  _forwardKey(event) {
    if (this.destroyed || !event.key) return;
    if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key)) return;

    const target = event.target;
    const tag = target?.tagName || "";
    if (target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;

    const host = this.container?.ownerDocument || document;
    const clone = new KeyboardEvent("keydown", {
      key: event.key,
      code: event.code,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      repeat: event.repeat,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    host.dispatchEvent(clone);
    if (clone.defaultPrevented) event.preventDefault();
  }

  _armSettle() {
    if (this.destroyed) return;
    window.clearTimeout(this.settleTimer);
    this.settleTimer = window.setTimeout(() => {
      if (this.destroyed) return;
      const location = this.getLocation();
      this.emit("relocate", location);
      this.emit("settled", location);
    }, SETTLE_DELAY);
  }

  _loadCurrentPosition() {
    const last = this.view?.lastLocation;
    if (!last) return;
    if (typeof last.fraction === "number" && Number.isFinite(last.fraction)) {
      this.fraction = clamp(last.fraction, 0, 1);
    }
    if (last.cfi) this.cfi = last.cfi;
  }

  /**
   * Force the first section/page (index 0, fraction 0). `view.init()` already
   * opens section 0 in the current foliate-js build; older builds can leave the
   * renderer untouched or at a landmark, so navigate explicitly when needed.
   */
  async _ensureFirstPage() {
    const view = this.view;
    if (!view) return;

    const contents = view.renderer?.getContents?.() || [];
    const onFirstSection = contents[0]?.index === 0;
    const fraction = Number(view.lastLocation?.fraction);
    if (onFirstSection && (!Number.isFinite(fraction) || fraction <= 0.001)) return;

    try {
      // `view.goTo(0)` resolves to `{ index: 0 }` — section 0 at its start.
      await view.goTo(0);
    } catch (error) {
      console.error("[epub] could not open at the first page", error);
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Navigation                                                              */
  /* ----------------------------------------------------------------------- */

  _normalizeTarget(target) {
    if (typeof target === "number" && Number.isFinite(target)) {
      return Math.max(0, Math.round(target) - 1);
    }
    if (typeof target === "string") {
      const value = target.trim();
      if (!value) return null;
      if (isCfi(value)) return value;
      if (/^\d+$/.test(value)) return Math.max(0, Number(value) - 1);
      return value; // href or fragment resolved by foliate
    }
    if (target && typeof target === "object" && Number.isFinite(target.fraction)) return target;
    return null;
  }

  async goTo(target) {
    if (!this.view) return;
    const resolved = this._normalizeTarget(target);
    if (resolved == null) return;
    try {
      await this.view.goTo(resolved);
    } catch (error) {
      console.error("[epub] could not navigate", error);
    }
    this._armSettle();
  }

  async next() {
    if (!this.view) return;
    try {
      await this.view.next();
    } catch (error) {
      console.error("[epub] next() failed", error);
    }
    this._armSettle();
  }

  async prev() {
    if (!this.view) return;
    try {
      await this.view.prev();
    } catch (error) {
      console.error("[epub] prev() failed", error);
    }
    this._armSettle();
  }

  getLocation() {
    const percentage = Number.isFinite(this.fraction)
      ? round2(clamp(this.fraction, 0, 1) * 100)
      : 0;
    return {
      location: this.cfi || "",
      locationType: "cfi",
      page: null,
      percentage,
    };
  }

  getPageCount() {
    return 0;
  }

  getToc() {
    return this.toc;
  }

  _buildToc() {
    const items = this.view?.book?.toc;
    if (!Array.isArray(items)) return [];
    const flat = [];
    const walk = (list, level) => {
      for (const item of list || []) {
        const label = String(item.label ?? item.title ?? "").trim();
        const href = typeof item.href === "string" ? item.href : null;
        if (label || href) {
          flat.push({ label: label || "Untitled", page: null, location: href, level });
        }
        const children = item.subitems || item.children;
        if (Array.isArray(children) && children.length) walk(children, level + 1);
      }
    };
    walk(items, 0);
    return flat;
  }

  /* ----------------------------------------------------------------------- */
  /* Zoom                                                                    */
  /* ----------------------------------------------------------------------- */

  setZoom(mode, value) {
    if (!this.view) {
      if (["width", "page", "none"].includes(mode)) this.fitMode = mode;
      if (Number.isFinite(value)) this.zoom = clamp(value, MIN_ZOOM, MAX_ZOOM);
      return;
    }

    if (mode === "width" || mode === "page") {
      this.fitMode = mode;
      this.zoom = Number.isFinite(value) ? clamp(value, MIN_ZOOM, MAX_ZOOM) : 1;
    } else if (mode === "none") {
      this.fitMode = "none";
      this.zoom = clamp(Number.isFinite(value) ? value : this.zoom, MIN_ZOOM, MAX_ZOOM);
    } else if (mode === "custom") {
      this.zoom = clamp(Number.isFinite(value) ? value : this.zoom, MIN_ZOOM, MAX_ZOOM);
    } else {
      return;
    }

    this._applyStyles();
    this.emit("zoom", { percent: this.getZoomPercent(), fitMode: this.fitMode });
  }

  zoomBy(factor) {
    const mode = this.fitMode === "none" ? "none" : "custom";
    this.setZoom(mode, this.zoom * factor);
  }

  getZoomPercent() {
    return Math.round(this.zoom * 100);
  }

  /* ----------------------------------------------------------------------- */
  /* Theme + typography                                                      */
  /* ----------------------------------------------------------------------- */

  setTheme(theme) {
    this.theme = theme || "light";
    this._applyStyles();
    this._reapplyAnnotations();
  }

  setTypography(settings) {
    this.typography = settings || null;
    this._applyStyles();
  }

  /* ----------------------------------------------------------------------- */
  /* Search                                                                  */
  /* ----------------------------------------------------------------------- */

  async search(query) {
    const needle = String(query || "").trim();
    if (!needle || !this.view) return [];

    const token = ++this.searchToken;
    const hits = [];
    try {
      for await (const result of this.view.search({ query: needle })) {
        if (this.destroyed || token !== this.searchToken) return hits;
        if (result === "done") break;
        if (Array.isArray(result?.subitems)) {
          for (const item of result.subitems) {
            if (!item?.cfi) continue;
            hits.push({
              page: null,
              location: item.cfi,
              snippet: String(item.excerpt || "").replace(/\s+/g, " ").trim(),
            });
            if (hits.length >= MAX_SEARCH_HITS) break;
          }
        } else if (result?.cfi) {
          hits.push({
            page: null,
            location: result.cfi,
            snippet: String(result.excerpt || "").replace(/\s+/g, " ").trim(),
          });
        }
        if (hits.length >= MAX_SEARCH_HITS) break;
      }
    } catch (error) {
      console.error("[epub] search failed", error);
    }
    return hits;
  }

  cancelSearch() {
    this.searchToken += 1;
    try {
      this.view?.clearSearch?.();
    } catch {
      /* ignore */
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Selection + annotations                                                 */
  /* ----------------------------------------------------------------------- */

  getSelection() {
    const contents = this.view?.renderer?.getContents?.() || [];
    for (const { index, doc } of contents) {
      const selection = doc?.defaultView?.getSelection?.();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) continue;
      const text = selection.toString().replace(/\s+/g, " ").trim();
      if (!text) continue;
      let location = "";
      try {
        location = this.view.getCFI(index, selection.getRangeAt(0));
      } catch {
        location = "";
      }
      return {
        page: null,
        text,
        location,
        locationType: "cfi",
        rects: [],
      };
    }
    return null;
  }

  setAnnotations(annotations) {
    this.annotations = Array.isArray(annotations) ? annotations.slice() : [];
    this._reapplyAnnotations();
  }

  async _reapplyAnnotations() {
    const view = this.view;
    if (!view || !this._ready || typeof view.addAnnotation !== "function") return;

    const token = (this._annotationToken || 0) + 1;
    this._annotationToken = token;
    const previous = Array.from(this._painted);
    this._painted.clear();

    for (const value of previous) {
      if (this.destroyed || token !== this._annotationToken) return;
      try {
        await view.deleteAnnotation({ value });
      } catch {
        /* the section holding this CFI may not be mounted */
      }
    }

    for (const annotation of this.annotations) {
      if (this.destroyed || token !== this._annotationToken) return;
      const location = annotation?.location;
      if (!isCfi(location)) continue;
      try {
        await view.addAnnotation({ value: location, color: annotation.color || "yellow" });
        this._painted.add(location);
      } catch (error) {
        console.error("[epub] could not paint annotation", error);
      }
    }
  }

  _onDrawAnnotation({ draw, annotation } = {}) {
    if (typeof draw !== "function") return;
    const fill =
      HIGHLIGHT_COLORS[annotation?.color] ||
      (typeof annotation?.color === "string" && annotation.color.startsWith("rgb")
        ? annotation.color
        : HIGHLIGHT_COLORS.yellow);
    const blend = this.theme === "dark" ? "screen" : "multiply";
    // foliate's overlay lives in the top document; create nodes there so the
    // SVG and its children share an ownerDocument.
    const svgDoc = document;

    draw((rects) => {
      const group = svgDoc.createElementNS(SVG_NS, "g");
      group.setAttribute("fill", fill);
      group.style.mixBlendMode = blend;
      for (const rect of rects) {
        const el = svgDoc.createElementNS(SVG_NS, "rect");
        el.setAttribute("x", String(rect.left));
        el.setAttribute("y", String(rect.top));
        el.setAttribute("width", String(rect.width));
        el.setAttribute("height", String(rect.height));
        el.setAttribute("rx", "2");
        group.appendChild(el);
      }
      return group;
    });
  }

  flashAnnotation(id) {
    const annotation = this.annotations.find(
      (item) => item?.id === id || item?.annotationId === id,
    );
    if (annotation && isCfi(annotation.location)) this.goTo(annotation.location);
  }

  /* ----------------------------------------------------------------------- */
  /* Teardown                                                                */
  /* ----------------------------------------------------------------------- */

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;

    window.clearTimeout(this.settleTimer);
    this._unbindViewEvents();

    if (this.activeDoc && this._keyHandler) {
      try {
        this.activeDoc.removeEventListener("keydown", this._keyHandler, true);
      } catch {
        /* ignore */
      }
    }

    try {
      this.view?.close?.();
    } catch {
      /* ignore */
    }
    if (this.view) this.view.remove();

    if (this.container) {
      this.container.style.overflow = this._previousOverflow || "";
      this.container.innerHTML = "";
      this.container.removeAttribute("data-epub-container");
    }

    this.view = null;
    this.container = null;
    this.activeDoc = null;
    this._keyHandler = null;
    this._painted.clear();
    this._boundDocs = new WeakSet();
    this._ready = false;
    this._initialising = false;
    this.toc = [];
    this.annotations = [];

    super.destroy();
  }
}

registerAdapter("epub", (context) => new EpubReaderAdapter(context));
