/**
 * adapter-cbz.js — the CBZ (comic archive) reader engine (SPEC §8.2, Slice 4B).
 *
 * Implements the ReaderAdapter contract on top of `fflate`:
 *   - unzips the archive in the browser (never in the Worker);
 *   - natural-sorts image entries so "page 10" follows "page 9";
 *   - lays pages out as a single page or a cover-alone double spread;
 *   - keeps object URLs for only the current group ±1 and revokes the rest;
 *   - fits width/page or free zooms, re-laying out on container resize;
 *   - renders low-resolution thumbnails for the sidebar on demand.
 *
 * CBZ files have no text, TOC or CFI, so page numbers are the canonical
 * location and search is intentionally empty.
 */

import { BaseReaderAdapter, registerAdapter } from "./adapter.js";
import { loadFflate } from "../vendor.js";

const SETTLE_DELAY = 250;
const RELAYOUT_DELAY = 120;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 6;
const THUMB_WIDTH = 150;
const THUMB_CACHE_LIMIT = 240;
const THUMB_QUALITY = 0.72;
const DEFAULT_ASPECT = 0.72;
const DOUBLE_MIN_WIDTH = 900;

const IMAGE_RE = /\.(jpe?g|png|gif|webp|avif|bmp|svg)$/i;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/** Map a file extension to the MIME type used for the blob URL. */
function mimeFor(name) {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  switch (ext) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "avif":
      return "image/avif";
    case "bmp":
      return "image/bmp";
    case "svg":
      return "image/svg+xml";
    default:
      return "application/octet-stream";
  }
}

export class CbzReaderAdapter extends BaseReaderAdapter {
  constructor(context) {
    super(context);

    this.container = null;
    this.docEl = null;
    this.stageEl = null;
    this.spreadEl = null;
    this._previousOverflow = "";

    this.pages = [];
    this.groups = [];
    this.currentGroup = 0;
    this.currentPage = 1;

    this.fitMode = "width";
    this.zoom = 1;
    this.scale = 1;
    this.spread = "auto";
    this.theme = "light";
    this.typography = null;
    this.pageFlow = "paginated";

    this.objectUrls = new Map();
    this.naturalSizes = new Map();
    this.sizePromises = new Map();
    this.thumbCache = new Map();
    this.thumbInFlight = new Map();

    this.resizeObserver = null;
    this.relayoutTimer = 0;
    this.settleTimer = 0;
    this._renderToken = 0;
  }

  /* ----------------------------------------------------------------------- */
  /* Configuration                                                           */
  /* ----------------------------------------------------------------------- */

  configure(prefs = {}) {
    if (["width", "page", "none"].includes(prefs.fitMode)) this.fitMode = prefs.fitMode;
    if (Number.isFinite(prefs.zoom)) this.zoom = clamp(prefs.zoom, MIN_ZOOM, MAX_ZOOM);
    if (prefs.theme) this.theme = prefs.theme;
    if (prefs.typography) this.typography = prefs.typography;
    if (prefs.pageFlow) this.pageFlow = prefs.pageFlow;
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
    this.container.setAttribute("data-cbz-container", "");

    const fflate = await loadFflate();
    if (this.destroyed) return;

    const response = await fetch(source.url);
    if (!response.ok) {
      throw new Error(`The book file could not be downloaded (HTTP ${response.status}).`);
    }
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (this.destroyed) return;

    const files = await this._decode(buffer, fflate);
    if (this.destroyed) return;

    this.pages = this._collectPages(files);
    if (this.pages.length === 0) {
      throw new Error("This comic archive has no readable image files.");
    }

    // The first page establishes the aspect ratio used for "auto" spreads and
    // the initial fit; wait for it before building the group layout.
    await this._ensureNatural(0);
    if (this.destroyed) return;

    this._buildGroups();

    this.docEl = document.createElement("div");
    this.docEl.className = "cbz-document";
    this.stageEl = document.createElement("div");
    this.stageEl.className = "cbz-stage";
    this.spreadEl = document.createElement("div");
    this.spreadEl.className = "cbz-spread";
    this.stageEl.appendChild(this.spreadEl);
    this.docEl.appendChild(this.stageEl);
    this.container.appendChild(this.docEl);

    this.currentGroup = 0;
    this.currentPage = 1;
    this._bindResize();

    await this._renderCurrent();
    if (this.destroyed) return;

    this.emit("ready", {
      pageCount: this.pages.length,
      format: "cbz",
      title: this.book?.title || "",
    });
    this._armSettle();
  }

  _decode(bytes, fflate) {
    return new Promise((resolve, reject) => {
      if (typeof fflate.unzip === "function") {
        try {
          fflate.unzip(bytes, (error, files) => {
            if (error) {
              reject(new Error(`The comic archive could not be read (${error.message || error}).`));
            } else {
              resolve(files || {});
            }
          });
        } catch (error) {
          reject(error);
        }
        return;
      }
      if (typeof fflate.unzipSync === "function") {
        try {
          resolve(fflate.unzipSync(bytes));
        } catch (error) {
          reject(error);
        }
        return;
      }
      reject(new Error("The ZIP library did not expose an unzip function."));
    });
  }

  _collectPages(files) {
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    return Object.keys(files)
      .filter((name) => {
        if (!name || name.endsWith("/")) return false;
        if (name.startsWith("__MACOSX/") || name.includes("/__MACOSX/")) return false;
        if (name.split("/").some((part) => part.startsWith("."))) return false;
        return IMAGE_RE.test(name);
      })
      .sort((a, b) => collator.compare(a, b))
      .map((name) => ({ name, data: files[name] }));
  }

  _buildGroups() {
    const count = this.pages.length;
    const double = this.spread === "double" || (this.spread === "auto" && this._autoDouble());
    this.groups = [];

    if (!double) {
      for (let index = 0; index < count; index += 1) this.groups.push([index]);
      return;
    }

    // Comics conventionally show the cover alone, then two pages per spread.
    let index = 0;
    if (count > 0) {
      this.groups.push([0]);
      index = 1;
    }
    for (; index < count; index += 2) {
      this.groups.push(index + 1 < count ? [index, index + 1] : [index]);
    }
  }

  _autoDouble() {
    const width = this.container?.clientWidth || 0;
    const height = this.container?.clientHeight || 0;
    // Show a two-page spread only when the viewport itself is wide/landscape.
    return width >= DOUBLE_MIN_WIDTH && width > height * 1.1;
  }

  /* ----------------------------------------------------------------------- */
  /* Object URLs + natural sizes                                             */
  /* ----------------------------------------------------------------------- */

  _urlFor(index) {
    if (this.destroyed) return "";
    if (this.objectUrls.has(index)) return this.objectUrls.get(index);
    const page = this.pages[index];
    if (!page) return "";
    const blob = new Blob([page.data], { type: mimeFor(page.name) });
    const url = URL.createObjectURL(blob);
    this.objectUrls.set(index, url);
    return url;
  }

  _ensureNatural(index) {
    if (this.naturalSizes.has(index)) return Promise.resolve(this.naturalSizes.get(index));
    if (this.sizePromises.has(index)) return this.sizePromises.get(index);
    if (this.destroyed) return Promise.resolve({ width: 800, height: 1200 });

    const promise = new Promise((resolve) => {
      const fallback = { width: 800, height: 1200 };
      const img = new Image();
      img.decoding = "async";
      const finish = (width, height) => {
        const size = {
          width: Number.isFinite(width) && width > 0 ? width : fallback.width,
          height: Number.isFinite(height) && height > 0 ? height : fallback.height,
        };
        this.naturalSizes.set(index, size);
        this.sizePromises.delete(index);
        resolve(size);
      };
      img.onload = () => finish(img.naturalWidth, img.naturalHeight);
      img.onerror = () => finish(fallback.width, fallback.height);
      img.src = this._urlFor(index);
    });

    this.sizePromises.set(index, promise);
    return promise;
  }

  _acquire(group) {
    const keep = new Set(group);
    const start = Math.max(0, this.currentGroup - 1);
    const end = Math.min(this.groups.length - 1, this.currentGroup + 1);
    for (let g = start; g <= end; g += 1) {
      for (const index of this.groups[g] || []) keep.add(index);
    }

    for (const index of keep) this._urlFor(index);
    for (const [index, url] of this.objectUrls) {
      if (!keep.has(index)) {
        URL.revokeObjectURL(url);
        this.objectUrls.delete(index);
      }
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Rendering                                                               */
  /* ----------------------------------------------------------------------- */

  async _renderCurrent() {
    if (this.destroyed || !this.spreadEl) return;
    const token = (this._renderToken || 0) + 1;
    this._renderToken = token;
    const group = this.groups[this.currentGroup] || [];
    if (group.length === 0) return;

    await Promise.all(group.map((index) => this._ensureNatural(index)));
    if (this.destroyed || !this.spreadEl || token !== this._renderToken) return;

    this._acquire(group);

    const sizes = group.map(
      (index) => this.naturalSizes.get(index) || { width: 800, height: 1200 },
    );
    const availW = Math.max(1, (this.container?.clientWidth || 0) - 32);
    const availH = Math.max(1, (this.container?.clientHeight || 0) - 32);
    const sumW = sizes.reduce((total, size) => total + size.width, 0);
    const maxH = sizes.reduce((tallest, size) => Math.max(tallest, size.height), 1);

    let fitScale = 1;
    if (this.fitMode === "page") fitScale = Math.min(availW / sumW, availH / maxH);
    else if (this.fitMode === "width") fitScale = availW / sumW;

    const raw = (this.fitMode === "none" ? 1 : fitScale) * this.zoom;
    this.scale = clamp(raw, MIN_ZOOM, MAX_ZOOM);

    const fragment = document.createDocumentFragment();
    group.forEach((index, order) => {
      const size = sizes[order];
      const pageEl = document.createElement("div");
      pageEl.className = "cbz-page";
      pageEl.dataset.page = String(index + 1);
      pageEl.style.width = `${Math.max(1, Math.round(size.width * this.scale))}px`;
      pageEl.style.height = `${Math.max(1, Math.round(size.height * this.scale))}px`;

      const img = document.createElement("img");
      img.className = "cbz-image";
      img.alt = `Page ${index + 1}`;
      img.decoding = "async";
      img.draggable = false;
      img.src = this._urlFor(index);

      pageEl.appendChild(img);
      fragment.appendChild(pageEl);
    });
    this.spreadEl.replaceChildren(fragment);

    const previous = this.currentPage;
    this.currentPage = group[0] + 1;
    if (previous !== this.currentPage) {
      this.emit("pagechange", {
        page: this.currentPage,
        previous,
        total: this.pages.length,
        ...this.getLocation(),
      });
    }
    this._armSettle();
  }

  /* ----------------------------------------------------------------------- */
  /* Navigation                                                              */
  /* ----------------------------------------------------------------------- */

  _normalizeTarget(target) {
    if (typeof target === "number" && Number.isFinite(target)) return Math.round(target);
    if (typeof target === "string") {
      const digits = target.replace(/[^\d]/g, "");
      if (digits) return Number.parseInt(digits, 10);
    }
    return null;
  }

  async goTo(target) {
    const page = this._normalizeTarget(target);
    if (!page || this.pages.length === 0 || this.groups.length === 0) return;
    const index = clamp(page, 1, this.pages.length) - 1;
    const group = this.groups.findIndex((entry) => entry.includes(index));
    if (group === -1) return;
    this.currentGroup = group;
    await this._renderCurrent();
  }

  async next() {
    if (this.groups.length === 0) return;
    if (this.currentGroup >= this.groups.length - 1) return;
    this.currentGroup += 1;
    await this._renderCurrent();
  }

  async prev() {
    if (this.groups.length === 0) return;
    if (this.currentGroup <= 0) return;
    this.currentGroup -= 1;
    await this._renderCurrent();
  }

  getLocation() {
    const total = this.pages.length;
    const page = total ? clamp(this.currentPage || 1, 1, total) : null;
    const percentage = total && page ? round2((page / total) * 100) : 0;
    return {
      location: page ? String(page) : "",
      locationType: "page",
      page,
      percentage,
    };
  }

  getPageCount() {
    return this.pages.length;
  }

  getToc() {
    return [];
  }

  /* ----------------------------------------------------------------------- */
  /* Zoom                                                                    */
  /* ----------------------------------------------------------------------- */

  setZoom(mode, value) {
    if (!this.docEl) {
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

    this._renderCurrent();
    this.emit("zoom", { percent: this.getZoomPercent(), fitMode: this.fitMode });
  }

  zoomBy(factor) {
    const mode = this.fitMode === "none" ? "none" : "custom";
    this.setZoom(mode, this.zoom * factor);
  }

  getZoomPercent() {
    if (this.fitMode === "none") return Math.round((this.scale || 1) * 100);
    return Math.round(this.zoom * 100);
  }

  setTheme(theme) {
    this.theme = theme || "light";
  }

  setTypography(settings) {
    this.typography = settings || null;
  }

  /* ----------------------------------------------------------------------- */
  /* Search + selection (not applicable to page images)                     */
  /* ----------------------------------------------------------------------- */

  async search() {
    return [];
  }

  getSelection() {
    return null;
  }

  setAnnotations() {}

  flashAnnotation() {}

  /* ----------------------------------------------------------------------- */
  /* Thumbnails                                                              */
  /* ----------------------------------------------------------------------- */

  async getThumbnails() {
    return this.pages.map((_, index) => {
      const size = this.naturalSizes.get(index);
      const aspect = size && size.height ? size.width / size.height : DEFAULT_ASPECT;
      return {
        page: index + 1,
        aspect,
        render: () => this._renderThumb(index),
      };
    });
  }

  _renderThumb(index) {
    if (this.thumbCache.has(index)) return Promise.resolve(this.thumbCache.get(index));
    if (this.thumbInFlight.has(index)) return this.thumbInFlight.get(index);

    const promise = (async () => {
      const page = this.pages[index];
      if (!page) return "";
      const blob = new Blob([page.data], { type: mimeFor(page.name) });

      let source = null;
      try {
        source = await createImageBitmap(blob);
      } catch {
        source = await this._imageFromBlob(blob);
      }
      if (!source || this.destroyed) {
        source?.close?.();
        return "";
      }

      const ratio =
        source.naturalWidth || source.width
          ? (source.naturalWidth || source.width) / (source.naturalHeight || source.height || 1)
          : DEFAULT_ASPECT;
      const width = THUMB_WIDTH;
      const height = Math.max(1, Math.round(width / (ratio || DEFAULT_ASPECT)));

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) return "";
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.drawImage(source, 0, 0, width, height);
      source.close?.();

      const url = canvas.toDataURL("image/jpeg", THUMB_QUALITY);
      this._cacheThumb(index, url);
      return url;
    })()
      .catch(() => "")
      .finally(() => this.thumbInFlight.delete(index));

    this.thumbInFlight.set(index, promise);
    return promise;
  }

  _imageFromBlob(blob) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });
  }

  _cacheThumb(index, url) {
    this.thumbCache.set(index, url);
    while (this.thumbCache.size > THUMB_CACHE_LIMIT) {
      const oldest = this.thumbCache.keys().next().value;
      this.thumbCache.delete(oldest);
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Events                                                                  */
  /* ----------------------------------------------------------------------- */

  _bindResize() {
    if (typeof ResizeObserver !== "function" || !this.container) return;
    this.resizeObserver = new ResizeObserver(() => {
      if (this.destroyed) return;
      window.clearTimeout(this.relayoutTimer);
      this.relayoutTimer = window.setTimeout(() => {
        if (!this.destroyed) this._renderCurrent();
      }, RELAYOUT_DELAY);
    });
    this.resizeObserver.observe(this.container);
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

  /* ----------------------------------------------------------------------- */
  /* Teardown                                                                */
  /* ----------------------------------------------------------------------- */

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;

    window.clearTimeout(this.settleTimer);
    window.clearTimeout(this.relayoutTimer);

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }

    for (const url of this.objectUrls.values()) URL.revokeObjectURL(url);
    this.objectUrls.clear();
    this.naturalSizes.clear();
    this.sizePromises.clear();
    this.thumbCache.clear();
    this.thumbInFlight.clear();

    if (this.docEl) this.docEl.remove();
    if (this.container) {
      this.container.style.overflow = this._previousOverflow || "";
      this.container.innerHTML = "";
      this.container.removeAttribute("data-cbz-container");
    }

    this.docEl = null;
    this.stageEl = null;
    this.spreadEl = null;
    this.container = null;
    this.pages = [];
    this.groups = [];

    super.destroy();
  }
}

registerAdapter("cbz", (context) => new CbzReaderAdapter(context));
