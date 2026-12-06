/**
 * adapter-pdf.js — the PDF reader engine (SPEC §8.2).
 *
 * Implements the format-agnostic `ReaderAdapter` contract with pdf.js:
 *   - continuous vertical scrolling with IntersectionObserver virtualization
 *     (only pages within ~one viewport of the visible area are rendered, and
 *     each page keeps a sized placeholder so scroll position never collapses);
 *   - device-pixel-ratio aware canvas rendering with cancellation;
 *   - a real pdf.js text layer so text can be selected and highlights mapped
 *     back to normalised page rectangles;
 *   - low-resolution, lazily rendered thumbnails for the sidebar;
 *   - TOC extraction from the document outline.
 *
 * The worker is loaded by `vendor.js` and runs same-origin from the CDN build.
 */

import { BaseReaderAdapter, registerAdapter } from "./adapter.js";
import { loadPdfJs } from "../vendor.js";

const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
const MAX_DPR = 2.5;
const RENDER_ROOT_MARGIN = "100% 0px 100% 0px";
const SETTLE_DELAY = 250;
const RELAYOUT_DELAY = 120;
const PAGE_SIZE_CONCURRENCY = 6;
const MAX_PREFETCH_PAGES = 600;
const THUMB_WIDTH = 150;
const THUMB_CACHE_LIMIT = 320;
const THUMB_QUALITY = 0.72;
const MAX_SEARCH_HITS = 300;
const ZOOM_STEP = 1.1;

/** Clamp a number into an inclusive range. */
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Round to two decimals (matches the progress contract). */
function round2(value) {
  return Math.round(value * 100) / 100;
}

export class PdfReaderAdapter extends BaseReaderAdapter {
  constructor(context) {
    super(context);

    this.pdfjs = null;
    this.loadingTask = null;
    this.pdf = null;
    this.container = null;

    this.docEl = null;
    this.pages = [];
    this.pageSizes = [];
    this.pageCount = 0;

    this.pageOffsets = [];
    this.pageHeights = [];

    this.baseScale = 1;
    this.scale = 1;
    this.fitMode = "width";
    this.zoom = 1;

    this.currentPage = 1;
    this.generation = 0;

    this.observer = null;
    this.resizeObserver = null;
    this.renderQueue = new Set();
    this.renderRaf = 0;
    this.scrollRaf = 0;
    this.zoomRaf = 0;
    this.relayoutTimer = 0;
    this.settleTimer = 0;

    this.toc = [];
    this.annotations = [];

    this.thumbCache = new Map();
    this.thumbInFlight = new Map();

    this.searchToken = 0;

    this.theme = "light";
    this.typography = null;

    this.rowGap = 16;
    this.paddingTop = 16;
    this.paddingBottom = 32;
    this.paddingLeft = 24;
    this.paddingRight = 24;

    this.floatDpr = 1;

    this._pendingZoomScale = null;
    this._touch = null;
    this._pinch = null;
    // True while `open()` mounts + positions the document, so initial layout,
    // resize and scroll events cannot record a transient page as progress.
    this._initialising = false;
    this.initTimer = 0;
    this._bound = {};
  }

  /* ----------------------------------------------------------------------- */
  /* Configuration                                                           */
  /* ----------------------------------------------------------------------- */

  configure(prefs = {}) {
    if (["width", "page", "none"].includes(prefs.fitMode)) this.fitMode = prefs.fitMode;
    if (Number.isFinite(prefs.zoom)) this.zoom = clamp(prefs.zoom, 0.25, 5);
    if (prefs.theme) this.theme = prefs.theme;
    if (prefs.typography) this.typography = prefs.typography;
  }

  /* ----------------------------------------------------------------------- */
  /* Lifecycle                                                               */
  /* ----------------------------------------------------------------------- */

  async open(container, source = {}) {
    if (!container) throw new Error("A reader container is required.");
    if (!source?.url) throw new Error("A document URL is required.");

    this.container = container;
    this.container.innerHTML = "";
    this.container.setAttribute("data-pdf-container", "");

    this.pdfjs = await loadPdfJs();
    if (this.destroyed) return;

    this.loadingTask = this.pdfjs.getDocument({
      url: source.url,
      // The presigned R2 URL carries its own auth; cookies are not needed and
      // would break on cross-origin presign hosts.
      withCredentials: false,
    });

    this.pdf = await this.loadingTask.promise;
    if (this.destroyed) {
      this._destroyPdf();
      return;
    }

    this.pageCount = this.pdf.numPages || 0;
    await this._preparePageSizes();
    if (this.destroyed) return;

    this.docEl = document.createElement("div");
    this.docEl.className = "pdf-document";
    this.container.appendChild(this.docEl);

    // First open must land on page 1 even if the container inherited a scroll
    // offset; the shell restores a saved page afterwards via `goTo()`.
    this._initialising = true;
    this._readLayoutMetrics();
    this._buildPageElements();
    this.currentPage = 1;
    this.container.scrollTop = 0;
    this._applyScale({ emitZoom: false });

    this._bindEvents();
    this._bindResize();

    await this._loadToc();
    if (this.destroyed) return;

    this.emit("ready", {
      pageCount: this.pageCount,
      format: "pdf",
      toc: this.toc,
      title: this.book?.title || "",
    });

    this._armSettle();
    this._releaseInitialPositioning();
  }

  async _preparePageSizes() {
    // Read page 1 to establish the default page box. Remaining pages are filled
    // with the same size and corrected on first render (most books are uniform,
    // which keeps the initial layout stable without fetching the whole file).
    let size = { width: 612, height: 792 };
    if (this.pageCount > 0) {
      try {
        const first = await this.pdf.getPage(1);
        const viewport = first.getViewport({ scale: 1 });
        size = { width: viewport.width, height: viewport.height };
      } catch (error) {
        console.warn("[pdf] could not read page 1 size", error);
      }
    }
    this.pageSizes = Array.from({ length: this.pageCount }, () => ({ ...size }));

    // Gently refine early page sizes so a non-uniform opening chapter does not
    // jump. This is bounded and never blocks `ready` beyond a short window.
    if (this.pageCount <= 1) return;
    const limit = Math.min(this.pageCount, MAX_PREFETCH_PAGES);
    let next = 2;
    let changed = false;

    const worker = async () => {
      while (!this.destroyed) {
        const index = next++;
        if (index > limit) return;
        try {
          const page = await this.pdf.getPage(index);
          const viewport = page.getViewport({ scale: 1 });
          this.pageSizes[index - 1] = { width: viewport.width, height: viewport.height };
          changed = true;
        } catch {
          /* keep the default size for unreadable pages */
        }
      }
    };

    await Promise.all(Array.from({ length: PAGE_SIZE_CONCURRENCY }, worker));
    if (changed && !this.destroyed) this._layoutPages();
  }

  _readLayoutMetrics() {
    if (!this.docEl) return;
    const style = getComputedStyle(this.docEl);
    this.paddingTop = parseFloat(style.paddingTop) || 16;
    this.paddingBottom = parseFloat(style.paddingBottom) || 32;
    this.paddingLeft = parseFloat(style.paddingLeft) || 24;
    this.paddingRight = parseFloat(style.paddingRight) || 24;
    const gap = style.rowGap && style.rowGap !== "normal" ? style.rowGap : style.gap;
    this.rowGap = parseFloat(gap) || 16;
  }

  _buildPageElements() {
    this.pages = [];
    const fragment = document.createDocumentFragment();
    for (let num = 1; num <= this.pageCount; num += 1) {
      const el = document.createElement("div");
      el.className = "pdf-page";
      el.dataset.page = String(num);

      const placeholder = document.createElement("div");
      placeholder.className = "pdf-page-placeholder";
      placeholder.textContent = String(num);
      el.appendChild(placeholder);

      fragment.appendChild(el);
      this.pages.push({
        num,
        el,
        placeholder,
        rendered: false,
        rendering: false,
        sizeResolved: false,
        canvas: null,
        textLayerEl: null,
        overlayEl: null,
        renderTask: null,
        token: null,
      });
    }
    this.docEl.appendChild(fragment);
  }

  /* ----------------------------------------------------------------------- */
  /* Layout + zoom                                                           */
  /* ----------------------------------------------------------------------- */

  _fitScale(mode, size) {
    const width = Math.max(1, this.container?.clientWidth || 0);
    const height = Math.max(1, this.container?.clientHeight || 0);
    const padX = this.paddingLeft + this.paddingRight;
    const padY = this.paddingTop + this.paddingBottom;
    const availW = Math.max(120, width - padX);
    const availH = Math.max(120, height - padY);
    const pageW = size?.width || 612;
    const pageH = size?.height || 792;
    if (mode === "page") return Math.min(availW / pageW, availH / pageH);
    return availW / pageW;
  }

  _layoutPages() {
    if (!this.docEl) return;
    const gap = this.rowGap;
    let top = this.paddingTop;
    this.pageOffsets = new Array(this.pageCount);
    this.pageHeights = new Array(this.pageCount);

    for (let i = 0; i < this.pageCount; i += 1) {
      const size = this.pageSizes[i] || { width: 612, height: 792 };
      const width = Math.max(1, Math.round(size.width * this.scale));
      const height = Math.max(1, Math.round(size.height * this.scale));
      const page = this.pages[i];
      if (page) {
        page.el.style.width = `${width}px`;
        page.el.style.height = `${height}px`;
      }
      this.pageOffsets[i] = top;
      this.pageHeights[i] = height;
      top += height + gap;
    }
  }

  /**
   * Recompute base scale, page boxes and observer. Used by zoom, prefs, resize
   * and page-size correction. Preserves the reading anchor when requested.
   */
  _applyScale({ preserve = false, emitZoom = true } = {}) {
    if (!this.docEl || this.destroyed) return;
    const initial = this._initialising;
    const position = preserve && !initial ? this._computePosition() : null;

    this.generation += 1;
    this._cancelAllRenders();
    this.floatDpr = this._dpr();

    const reference = this.pageSizes[0] || { width: 612, height: 792 };
    this.baseScale = this.fitMode === "none" ? 1 : this._fitScale(this.fitMode, reference);
    const raw = this.fitMode === "none" ? this.zoom : this.baseScale * this.zoom;
    this.scale = clamp(raw, MIN_SCALE, MAX_SCALE);

    this._layoutPages();
    this._restartObserver();
    if (initial) {
      // Pin the very top of page 1 while the document mounts; a preserved
      // anchor would otherwise drift as page boxes resolve.
      this._scrollToTop();
    } else if (position) {
      this._scrollToPosition(position.page, position.fraction, false);
    }

    const previousPage = this.currentPage;
    this.currentPage = initial ? 1 : this._pageAtOffset(this._probeOffset());
    if (!initial && this.currentPage !== previousPage) {
      this.emit("pagechange", {
        page: this.currentPage,
        previous: previousPage,
        total: this.pageCount,
        ...this.getLocation(),
      });
    }
    if (emitZoom) {
      this.emit("zoom", { percent: this.getZoomPercent(), fitMode: this.fitMode });
    }

    // Render the page under the anchor immediately; the observer handles the rest.
    this.renderQueue.add(this.currentPage);
    this._scheduleRenderFlush();
  }

  setZoom(mode, value) {
    if (!this.docEl) {
      // Stored until open() runs, so preferences survive the async load.
      if (["width", "page", "none"].includes(mode)) this.fitMode = mode;
      if (Number.isFinite(value)) this.zoom = clamp(value, 0.25, 5);
      return;
    }

    if (mode === "width" || mode === "page") {
      this.fitMode = mode;
      this.zoom = Number.isFinite(value) ? clamp(value, 0.25, 5) : 1;
    } else if (mode === "none") {
      this.fitMode = "none";
      this.zoom = clamp(Number.isFinite(value) ? value : this.zoom, MIN_SCALE, MAX_SCALE);
    } else if (mode === "custom") {
      const next = clamp(Number.isFinite(value) ? value : this.zoom, MIN_SCALE, MAX_SCALE);
      this.zoom = next;
      if (this.fitMode === "none") this.fitMode = "none";
    } else {
      return;
    }

    this._applyScale({ preserve: true, emitZoom: true });
  }

  /** Multiply the current zoom (used by +/- buttons, wheel and shortcuts). */
  zoomBy(factor) {
    if (this.fitMode === "none") {
      this.setZoom("none", this.scale * factor);
    } else {
      this.setZoom("custom", this.zoom * factor);
    }
  }

  getZoomPercent() {
    if (this.fitMode === "none") return Math.round(this.scale * 100);
    return Math.round(this.zoom * 100);
  }

  /* ----------------------------------------------------------------------- */
  /* Scroll position + navigation                                            */
  /* ----------------------------------------------------------------------- */

  _probeOffset() {
    const base = this.docEl ? this.docEl.offsetTop : 0;
    return Math.max(0, (this.container?.scrollTop || 0) - base + 8);
  }

  _pageAtOffset(offset) {
    const count = this.pageOffsets.length;
    if (count === 0) return 1;
    let low = 0;
    let high = count - 1;
    let answer = 0;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (this.pageOffsets[mid] <= offset) {
        answer = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return answer + 1;
  }

  _computePosition() {
    const offset = this._probeOffset();
    const page = this._pageAtOffset(offset);
    const index = page - 1;
    const top = this.pageOffsets[index] ?? 0;
    const height = this.pageHeights[index] || 1;
    return { page, fraction: clamp((offset - top) / height, 0, 1) };
  }

  _scrollToPosition(page, fraction, smooth) {
    if (!this.container) return;
    const index = clamp(page, 1, Math.max(1, this.pageCount)) - 1;
    const top = this.pageOffsets[index] ?? 0;
    const height = this.pageHeights[index] || 1;
    const base = this.docEl ? this.docEl.offsetTop : 0;
    const y = base + top + fraction * height - 8;
    try {
      this.container.scrollTo({ top: Math.max(0, y), behavior: smooth ? "smooth" : "auto" });
    } catch {
      this.container.scrollTop = Math.max(0, y);
    }
  }

  /** Jump to the very top of the document, bypassing CSS smooth scrolling. */
  _scrollToTop() {
    if (!this.container) return;
    this.container.scrollTop = 0;
  }

  /**
   * Leave the initial page-1 positioning phase once mounting has settled. The
   * delay outlasts the queued resize relayout so a transient offset caused by
   * loading-overlay removal cannot be captured as reading progress.
   */
  _releaseInitialPositioning() {
    window.clearTimeout(this.initTimer);
    this.initTimer = window.setTimeout(() => {
      this._initialising = false;
    }, RELAYOUT_DELAY + 120);
  }

  _normalizeTarget(target) {
    if (typeof target === "number" && Number.isFinite(target)) return Math.round(target);
    if (typeof target === "string") {
      const digits = target.replace(/[^\d]/g, "");
      if (digits) return Number.parseInt(digits, 10);
    }
    return null;
  }

  async goTo(target) {
    if (this.pageCount === 0) return;
    const requested = this._normalizeTarget(target);
    // Missing/zero/invalid targets mean "the beginning" — snap to page 1.
    const page = clamp(Number.isFinite(requested) ? requested : 1, 1, this.pageCount);
    // An explicit navigation supersedes the initial page-1 positioning phase.
    this._initialising = false;
    window.clearTimeout(this.initTimer);
    this._scrollToPosition(page, 0, false);
    this._setCurrentPage(page, true);
    this._armSettle();
  }

  async next() {
    if (this.pageCount === 0) return;
    await this.goTo(Math.min(this.pageCount, (this.currentPage || 1) + 1));
  }

  async prev() {
    if (this.pageCount === 0) return;
    await this.goTo(Math.max(1, (this.currentPage || 1) - 1));
  }

  _setCurrentPage(page, force = false) {
    if (!force && page === this.currentPage) return;
    const previous = this.currentPage;
    this.currentPage = page;
    this.emit("pagechange", {
      page,
      previous,
      total: this.pageCount,
      ...this.getLocation(),
    });
  }

  getLocation() {
    const page = this.pageCount ? clamp(this.currentPage || 1, 1, this.pageCount) : 1;
    const percentage = this.pageCount ? round2((page / this.pageCount) * 100) : 0;
    return {
      location: String(page),
      locationType: "page",
      page: this.pageCount ? page : null,
      percentage,
    };
  }

  getPageCount() {
    return this.pageCount;
  }

  /* ----------------------------------------------------------------------- */
  /* Virtualization                                                          */
  /* ----------------------------------------------------------------------- */

  _restartObserver() {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (typeof IntersectionObserver !== "function" || !this.container) return;
    this.observer = new IntersectionObserver(
      (entries) => this._onIntersect(entries),
      { root: this.container, rootMargin: RENDER_ROOT_MARGIN, threshold: 0 },
    );
    for (const page of this.pages) this.observer.observe(page.el);
  }

  _onIntersect(entries) {
    for (const entry of entries) {
      const num = Number(entry.target.dataset.page);
      if (!num) continue;
      if (entry.isIntersecting) {
        this.renderQueue.add(num);
      } else {
        this._unrenderPage(num);
      }
    }
    this._scheduleRenderFlush();
  }

  _scheduleRenderFlush() {
    if (this.renderRaf || this.destroyed) return;
    this.renderRaf = requestAnimationFrame(() => {
      this.renderRaf = 0;
      const queue = Array.from(this.renderQueue).sort((a, b) => a - b);
      this.renderQueue.clear();
      for (const num of queue) this._renderPage(num);
    });
  }

  _dpr() {
    const value = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    return clamp(value, 1, MAX_DPR);
  }

  async _renderPage(num) {
    const page = this.pages[num - 1];
    if (!page || this.destroyed || page.rendered || page.rendering) return;
    if (!page.el.isConnected) return;

    page.rendering = true;
    const token = Symbol(`render-${num}`);
    page.token = token;
    const generation = this.generation;

    try {
      const pdfPage = await this.pdf.getPage(num);
      if (this.destroyed || generation !== this.generation || page.token !== token) return;

      const viewport = pdfPage.getViewport({ scale: this.scale });
      this._resolvePageSize(num, pdfPage, viewport);

      const dpr = this.floatDpr || this._dpr();
      const canvas = document.createElement("canvas");
      canvas.className = "pdf-canvas";
      canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
      canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
      canvas.style.width = `${Math.max(1, Math.round(viewport.width))}px`;
      canvas.style.height = `${Math.max(1, Math.round(viewport.height))}px`;

      const context = canvas.getContext("2d", { alpha: false });
      const renderTask = pdfPage.render({
        canvasContext: context,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      });
      page.renderTask = renderTask;
      page.el.insertBefore(canvas, page.el.firstChild);

      await renderTask.promise;
      page.renderTask = null;
      if (this.destroyed || generation !== this.generation || page.token !== token) {
        canvas.remove();
        return;
      }

      page.canvas = canvas;
      page.rendered = true;
      if (page.placeholder) page.placeholder.style.display = "none";

      await this._renderTextLayer(num, pdfPage, viewport, generation, token);
      if (this.destroyed || generation !== this.generation || page.token !== token) return;

      this._paintOverlay(num);
      this._armSettle();
    } catch (error) {
      if (error?.name !== "RenderingCancelledException" && !this.destroyed) {
        console.warn(`[pdf] page ${num} failed to render`, error);
      }
    } finally {
      page.rendering = false;
      if (page.token === token) page.token = null;
    }
  }

  /** Replace the page-one estimate with the real page box on first render. */
  _resolvePageSize(num, pdfPage, viewport) {
    const page = this.pages[num - 1];
    if (!page || page.sizeResolved) return;
    page.sizeResolved = true;

    const intrinsic = {
      width: viewport.width / this.scale,
      height: viewport.height / this.scale,
    };
    const current = this.pageSizes[num - 1];
    if (
      current &&
      (Math.abs(current.width - intrinsic.width) > 1 || Math.abs(current.height - intrinsic.height) > 1)
    ) {
      const position = this._initialising ? null : this._computePosition();
      this.pageSizes[num - 1] = intrinsic;
      this._layoutPages();
      if (this._initialising) this._scrollToTop();
      else if (position) this._scrollToPosition(position.page, position.fraction, false);
    }
  }

  _unrenderPage(num) {
    const page = this.pages[num - 1];
    if (!page) return;
    if (page.renderTask) {
      try {
        page.renderTask.cancel();
      } catch {
        /* ignore cancellation races */
      }
      page.renderTask = null;
    }
    page.token = null;
    if (page.canvas) {
      page.canvas.remove();
      page.canvas = null;
    }
    if (page.textLayerEl) {
      page.textLayerEl.remove();
      page.textLayerEl = null;
    }
    if (page.overlayEl) {
      page.overlayEl.remove();
      page.overlayEl = null;
    }
    page.rendered = false;
    page.rendering = false;
    if (page.placeholder) page.placeholder.style.display = "";
  }

  _cancelAllRenders() {
    for (const page of this.pages) {
      if (page.renderTask) {
        try {
          page.renderTask.cancel();
        } catch {
          /* ignore */
        }
        page.renderTask = null;
      }
      page.token = null;
      page.rendering = false;
      if (page.canvas) {
        page.canvas.remove();
        page.canvas = null;
      }
      if (page.textLayerEl) {
        page.textLayerEl.remove();
        page.textLayerEl = null;
      }
      if (page.overlayEl) {
        page.overlayEl.remove();
        page.overlayEl = null;
      }
      page.rendered = false;
      if (page.placeholder) page.placeholder.style.display = "";
    }
    this.renderQueue.clear();
  }

  /* ----------------------------------------------------------------------- */
  /* Text layer                                                              */
  /* ----------------------------------------------------------------------- */

  async _renderTextLayer(num, pdfPage, viewport, generation, token) {
    const page = this.pages[num - 1];
    if (!page || page.textLayerEl) return;

    const container = document.createElement("div");
    container.className = "pdf-text-layer";
    container.style.width = `${Math.max(1, Math.round(viewport.width))}px`;
    container.style.height = `${Math.max(1, Math.round(viewport.height))}px`;
    container.style.setProperty("--scale-factor", String(this.scale));
    container.style.setProperty("--total-scale-factor", String(this.scale));
    page.el.appendChild(container);
    page.textLayerEl = container;

    const pdfjs = this.pdfjs;
    try {
      if (pdfjs?.TextLayer) {
        const source = pdfPage.streamTextContent
          ? pdfPage.streamTextContent()
          : await pdfPage.getTextContent();
        if (this.destroyed || generation !== this.generation || page.token !== token) return;
        const layer = new pdfjs.TextLayer({
          textContentSource: source,
          container,
          viewport,
        });
        await layer.render();
        return;
      }

      if (typeof pdfjs?.renderTextLayer === "function") {
        const textContent = await pdfPage.getTextContent();
        if (this.destroyed || generation !== this.generation || page.token !== token) return;
        const task = pdfjs.renderTextLayer({
          textContentSource: textContent,
          textContent,
          container,
          viewport,
          textDivs: [],
        });
        if (task?.promise) await task.promise;
        return;
      }

      await this._manualTextLayer(pdfPage, viewport, container);
    } catch (error) {
      if (error?.name !== "RenderingCancelledException") {
        console.warn(`[pdf] text layer for page ${num} failed`, error);
      }
      container.remove();
      if (page.textLayerEl === container) page.textLayerEl = null;
    }
  }

  /** Last-resort text layer for pdf.js builds without a text-layer helper. */
  async _manualTextLayer(pdfPage, viewport, container) {
    const Util = this.pdfjs?.Util;
    if (!Util?.transform) return;
    const textContent = await pdfPage.getTextContent();
    const fragment = document.createDocumentFragment();
    for (const item of textContent.items || []) {
      if (!item?.str) continue;
      const tx = Util.transform(viewport.transform, item.transform);
      const fontHeight = Math.hypot(tx[2], tx[3]);
      if (!fontHeight) continue;
      const span = document.createElement("span");
      span.textContent = item.str;
      span.style.left = `${tx[4]}px`;
      span.style.top = `${tx[5] - fontHeight}px`;
      span.style.fontSize = `${fontHeight}px`;
      span.style.fontFamily = "sans-serif";
      fragment.appendChild(span);
    }
    container.replaceChildren(fragment);
  }

  /* ----------------------------------------------------------------------- */
  /* Selection + annotations                                                 */
  /* ----------------------------------------------------------------------- */

  _pageElementForNode(node) {
    let current = node;
    while (current && current !== this.docEl) {
      if (current.nodeType === 1 && current.classList?.contains("pdf-page")) return current;
      current = current.parentNode;
    }
    return null;
  }

  getSelection() {
    if (typeof window === "undefined" || !this.container) return null;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

    const text = selection.toString().trim();
    if (!text) return null;

    const range = selection.getRangeAt(0);
    const pageEl = this._pageElementForNode(range.commonAncestorContainer);
    if (!pageEl) return null;

    const pageRect = pageEl.getBoundingClientRect();
    if (pageRect.width < 1 || pageRect.height < 1) return null;

    const rects = [];
    for (const rect of Array.from(range.getClientRects())) {
      if (rect.width < 1 || rect.height < 1) continue;
      const x = (rect.left - pageRect.left) / pageRect.width;
      const y = (rect.top - pageRect.top) / pageRect.height;
      const w = rect.width / pageRect.width;
      const h = rect.height / pageRect.height;
      if (x < -0.2 || x > 1.2) continue;
      rects.push({
        x: round2(clamp(x, 0, 1)),
        y: round2(clamp(y, 0, 1)),
        w: round2(clamp(w, 0, 1)),
        h: round2(clamp(h, 0, 1)),
      });
    }
    if (!rects.length) return null;

    return { page: Number(pageEl.dataset.page), text, rects };
  }

  setAnnotations(list) {
    this.annotations = Array.isArray(list) ? list : [];
    for (const page of this.pages) {
      if (page.rendered) this._paintOverlay(page.num);
    }
  }

  _paintOverlay(num) {
    const page = this.pages[num - 1];
    if (!page) return;

    let overlay = page.overlayEl;
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.className = "pdf-overlay";
      page.el.appendChild(overlay);
      page.overlayEl = overlay;
    }
    overlay.innerHTML = "";

    for (const annotation of this.annotations) {
      if (Number(annotation?.page) !== num) continue;
      const rects = Array.isArray(annotation.rects) ? annotation.rects : [];
      if (!rects.length) continue;
      for (const rect of rects) {
        const node = document.createElement("div");
        node.className = "pdf-highlight";
        node.dataset.annotationId = annotation.id;
        node.style.left = `${rect.x * 100}%`;
        node.style.top = `${rect.y * 100}%`;
        node.style.width = `${rect.w * 100}%`;
        node.style.height = `${rect.h * 100}%`;
        if (annotation.color) node.style.background = annotation.color;
        overlay.appendChild(node);
      }
    }
  }

  async flashAnnotation(id) {
    const annotation = this.annotations.find((item) => item.id === id);
    if (!annotation) return;
    const page = Number(annotation.page) || this._normalizeTarget(annotation.location);
    if (!page) return;

    await this.goTo(page);

    const pulse = () => {
      const overlay = this.pages[page - 1]?.overlayEl;
      if (!overlay) return false;
      const nodes = overlay.querySelectorAll(".pdf-highlight");
      let found = false;
      for (const node of nodes) {
        if (node.dataset.annotationId !== id) continue;
        found = true;
        node.classList.remove("is-flashing");
        void node.offsetWidth;
        node.classList.add("is-flashing");
      }
      return found;
    };

    if (pulse()) return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      if (this.destroyed || pulse() || attempts > 20) window.clearInterval(timer);
    }, 100);
  }

  /* ----------------------------------------------------------------------- */
  /* Table of contents                                                       */
  /* ----------------------------------------------------------------------- */

  async _loadToc() {
    this.toc = [];
    if (!this.pdf) return;
    let outline = null;
    try {
      outline = await this.pdf.getOutline();
    } catch {
      outline = null;
    }
    if (!outline || outline.length === 0) return;

    const flat = [];
    const resolvePage = async (dest) => {
      try {
        let target = dest;
        if (typeof target === "string") target = await this.pdf.getDestination(target);
        if (!Array.isArray(target) || target.length === 0) return null;
        const ref = target[0];
        if (typeof ref === "number") return ref + 1;
        const index = await this.pdf.getPageIndex(ref);
        return index + 1;
      } catch {
        return null;
      }
    };

    const walk = async (items, level) => {
      for (const item of items) {
        if (this.destroyed) return;
        const page = await resolvePage(item.dest);
        flat.push({
          label: item.title || "Untitled",
          page: page != null ? clamp(page, 1, Math.max(1, this.pageCount)) : null,
          location: page != null ? String(page) : null,
          level,
        });
        if (item.items?.length) await walk(item.items, level + 1);
      }
    };

    await walk(outline, 0);
    this.toc = flat;
  }

  getToc() {
    return this.toc;
  }

  /* ----------------------------------------------------------------------- */
  /* Thumbnails                                                              */
  /* ----------------------------------------------------------------------- */

  async getThumbnails() {
    if (!this.pdf || this.pageCount === 0) return [];
    const reference = this.pageSizes[0] || { width: 612, height: 792 };
    const aspect = reference.height ? reference.width / reference.height : 0.72;
    const list = [];
    for (let num = 1; num <= this.pageCount; num += 1) {
      list.push({
        page: num,
        aspect,
        render: () => this._renderThumb(num),
      });
    }
    return list;
  }

  async _renderThumb(num) {
    if (this.thumbCache.has(num)) return this.thumbCache.get(num);
    if (this.thumbInFlight.has(num)) return this.thumbInFlight.get(num);

    const promise = (async () => {
      const pdfPage = await this.pdf.getPage(num);
      const base = pdfPage.getViewport({ scale: 1 });
      const scale = THUMB_WIDTH / Math.max(1, base.width);
      const viewport = pdfPage.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      const context = canvas.getContext("2d", { alpha: false });
      await pdfPage.render({ canvasContext: context, viewport }).promise;
      const url = canvas.toDataURL("image/jpeg", THUMB_QUALITY);
      this._cacheThumb(num, url);
      return url;
    })();

    this.thumbInFlight.set(num, promise);
    try {
      return await promise;
    } finally {
      this.thumbInFlight.delete(num);
    }
  }

  _cacheThumb(num, url) {
    this.thumbCache.set(num, url);
    while (this.thumbCache.size > THUMB_CACHE_LIMIT) {
      const oldest = this.thumbCache.keys().next().value;
      this.thumbCache.delete(oldest);
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Search                                                                  */
  /* ----------------------------------------------------------------------- */

  async search(query) {
    const needle = String(query || "").trim().toLowerCase();
    if (!needle || !this.pdf) return [];

    const token = ++this.searchToken;
    const hits = [];

    for (let num = 1; num <= this.pageCount; num += 1) {
      if (this.destroyed || token !== this.searchToken) return hits;
      let text = "";
      try {
        const pdfPage = await this.pdf.getPage(num);
        const content = await pdfPage.getTextContent();
        text = (content.items || [])
          .map((item) => (typeof item.str === "string" ? item.str : ""))
          .join(" ");
      } catch {
        continue;
      }

      const haystack = text.toLowerCase();
      let index = haystack.indexOf(needle);
      let pageHits = 0;
      while (index !== -1) {
        const start = Math.max(0, index - 36);
        const end = Math.min(text.length, index + needle.length + 36);
        hits.push({
          page: num,
          snippet: text.slice(start, end).replace(/\s+/g, " ").trim(),
        });
        pageHits += 1;
        if (hits.length >= MAX_SEARCH_HITS || pageHits >= 50) break;
        index = haystack.indexOf(needle, index + needle.length);
      }
      if (hits.length >= MAX_SEARCH_HITS) break;
      // Yield between pages so typing stays responsive on long documents.
      if (num % 8 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    }

    return hits;
  }

  cancelSearch() {
    this.searchToken += 1;
  }

  /* ----------------------------------------------------------------------- */
  /* Theme + typography (canvas filters are handled in CSS)                  */
  /* ----------------------------------------------------------------------- */

  setTheme(theme) {
    this.theme = theme;
  }

  setTypography(settings) {
    this.typography = settings;
  }

  /* ----------------------------------------------------------------------- */
  /* Events                                                                  */
  /* ----------------------------------------------------------------------- */

  _bindEvents() {
    if (!this.container) return;

    this._bound.scroll = () => this._onScroll();
    this._bound.touchStart = (event) => this._onTouchStart(event);
    this._bound.touchMove = (event) => this._onTouchMove(event);
    this._bound.touchEnd = (event) => this._onTouchEnd(event);
    this._bound.wheel = (event) => this._onWheel(event);

    this.container.addEventListener("scroll", this._bound.scroll, { passive: true });
    this.container.addEventListener("touchstart", this._bound.touchStart, { passive: true });
    this.container.addEventListener("touchmove", this._bound.touchMove, { passive: false });
    this.container.addEventListener("touchend", this._bound.touchEnd, { passive: true });
    this.container.addEventListener("wheel", this._bound.wheel, { passive: false });
  }

  _unbindEvents() {
    if (!this.container || !this._bound.scroll) return;
    this.container.removeEventListener("scroll", this._bound.scroll);
    this.container.removeEventListener("touchstart", this._bound.touchStart);
    this.container.removeEventListener("touchmove", this._bound.touchMove);
    this.container.removeEventListener("touchend", this._bound.touchEnd);
    this.container.removeEventListener("wheel", this._bound.wheel);
    this._bound = {};
  }

  _bindResize() {
    if (typeof ResizeObserver !== "function" || !this.container) return;
    this.resizeObserver = new ResizeObserver(() => {
      if (this.destroyed) return;
      window.clearTimeout(this.relayoutTimer);
      this.relayoutTimer = window.setTimeout(() => {
        if (this.destroyed) return;
        this._readLayoutMetrics();
        this._applyScale({ preserve: true, emitZoom: false });
        this._setCurrentPage(this.currentPage, true);
      }, RELAYOUT_DELAY);
    });
    this.resizeObserver.observe(this.container);
  }

  _onScroll() {
    // Ignore scrolls caused by mounting/resizing before the first page settles.
    if (this._initialising || this.scrollRaf || this.destroyed) return;
    this.scrollRaf = requestAnimationFrame(() => {
      this.scrollRaf = 0;
      if (this.destroyed) return;
      const page = this._pageAtOffset(this._probeOffset());
      this._setCurrentPage(page, false);
      this._armSettle();
    });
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

  _onTouchStart(event) {
    if (event.touches.length === 2) {
      this._pinch = {
        distance: this._touchDistance(event.touches),
        scale: this.scale,
      };
      this._touch = null;
      return;
    }
    if (event.touches.length === 1) {
      const touch = event.touches[0];
      this._touch = { x: touch.clientX, y: touch.clientY, time: Date.now() };
    }
  }

  _onTouchMove(event) {
    if (this._pinch && event.touches.length === 2) {
      event.preventDefault();
      const distance = this._touchDistance(event.touches);
      const ratio = distance / (this._pinch.distance || distance);
      this._pendingZoomScale = clamp(this._pinch.scale * ratio, MIN_SCALE, MAX_SCALE);
      if (!this.zoomRaf) {
        this.zoomRaf = requestAnimationFrame(() => {
          this.zoomRaf = 0;
          if (this.destroyed || this._pendingZoomScale == null) return;
          this.setZoom("none", this._pendingZoomScale);
          this._pendingZoomScale = null;
        });
      }
    }
  }

  _onTouchEnd(event) {
    if (this._pinch && event.touches.length < 2) {
      this._pinch = null;
      return;
    }
    if (!this._touch || !event.changedTouches?.length) {
      this._touch = null;
      return;
    }
    const touch = event.changedTouches[0];
    const dx = touch.clientX - this._touch.x;
    const dy = touch.clientY - this._touch.y;
    const elapsed = Date.now() - this._touch.time;
    this._touch = null;

    const noHorizontalOverflow =
      this.container.scrollWidth <= this.container.clientWidth + 2;
    if (elapsed < 600 && Math.abs(dx) > 60 && Math.abs(dy) < 50 && noHorizontalOverflow) {
      if (dx < 0) this.next();
      else this.prev();
    }
  }

  _touchDistance(touches) {
    const [a, b] = touches;
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  }

  _onWheel(event) {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP;
    this.zoomBy(factor);
  }

  /* ----------------------------------------------------------------------- */
  /* Teardown                                                                */
  /* ----------------------------------------------------------------------- */

  _destroyPdf() {
    try {
      this.loadingTask?.destroy?.();
    } catch {
      /* ignore */
    }
    try {
      this.pdf?.destroy?.();
    } catch {
      /* ignore */
    }
    this.loadingTask = null;
    this.pdf = null;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation += 1;

    this._cancelAllRenders();
    if (this.renderRaf) cancelAnimationFrame(this.renderRaf);
    if (this.scrollRaf) cancelAnimationFrame(this.scrollRaf);
    if (this.zoomRaf) cancelAnimationFrame(this.zoomRaf);
    this.renderRaf = 0;
    this.scrollRaf = 0;
    this.zoomRaf = 0;

    window.clearTimeout(this.settleTimer);
    window.clearTimeout(this.relayoutTimer);
    window.clearTimeout(this.initTimer);
    this._initialising = false;

    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }

    this._unbindEvents();
    this._destroyPdf();

    if (this.docEl) this.docEl.remove();
    if (this.container) this.container.innerHTML = "";

    this.docEl = null;
    this.container = null;
    this.pages = [];
    this.pageSizes = [];
    this.pageOffsets = [];
    this.pageHeights = [];
    this.thumbCache.clear();
    this.thumbInFlight.clear();

    super.destroy();
  }
}

registerAdapter("pdf", (context) => new PdfReaderAdapter(context));
