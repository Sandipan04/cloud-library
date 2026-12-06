/**
 * adapter.js — the format-agnostic reader adapter contract.
 *
 * Every reader engine (PDF now; EPUB/CBZ in Slice 4B) implements the same
 * interface from SPEC §8.2 so the shell, sidebar, shortcuts and progress sync
 * stay format-agnostic. The base class also runs a small factory registry.
 *
 * Events dispatched by adapters (via `dispatchEvent`):
 *   - `ready`    { pageCount, format }      document is loaded
 *   - `relocate` { location, locationType, page, percentage }  settled position
 *   - `settled`  same payload                     observer went quiet
 *   - `zoom`     { percent, fitMode }             zoom changed
 *   - `error`    { message }                      unrecoverable load error
 */

export class BaseReaderAdapter extends EventTarget {
  /**
   * @param {object} context
   * @param {object} [context.book]   book DTO
   * @param {(message:string, type?:string)=>void} [context.notify] toast helper
   */
  constructor({ book = null, notify = null } = {}) {
    super();
    this.book = book;
    this.notify = typeof notify === "function" ? notify : () => {};
    this.destroyed = false;
  }

  /** Emit a typed CustomEvent unless the adapter has been torn down. */
  emit(type, detail = {}) {
    if (this.destroyed) return;
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  /* ---- Required by the SPEC §8.2 interface ------------------------------ */

  async open(_container, _source) {
    throw new Error("open() must be implemented by the adapter.");
  }

  async goTo(_target) {
    throw new Error("goTo() must be implemented by the adapter.");
  }

  async next() {
    throw new Error("next() must be implemented by the adapter.");
  }

  async prev() {
    throw new Error("prev() must be implemented by the adapter.");
  }

  getLocation() {
    return { location: "", locationType: "page", page: null, percentage: 0 };
  }

  /** @returns {Array<{label:string, page:number|null, location:string|null, level:number}>} */
  getToc() {
    return [];
  }

  /** @returns {Promise<Array<{page:number, aspect:number, render:()=>Promise<string>}>>} */
  async getThumbnails() {
    return [];
  }

  /** @returns {Promise<Array<{page:number, text:string}>>} */
  async search(_query) {
    return [];
  }

  setTheme(_theme) {}

  setTypography(_settings) {}

  setZoom(_mode, _value) {}

  destroy() {
    this.destroyed = true;
  }

  /* ---- Optional extensions used by the Okular shell --------------------- */

  /** Total pages (PDF/CBZ) or 0 when the format has no fixed pages. */
  getPageCount() {
    return 0;
  }

  /**
   * Apply persisted reader preferences before `open()`. Adapters that need them
   * for the very first layout (fit mode, zoom, typography) override this; by
   * default it is a no-op.
   * @param {object} _prefs
   */
  configure(_prefs) {}

  /**
   * Current text selection mapped to the document.
   * @returns {null | {page:number, text:string, rects:Array<{x:number,y:number,w:number,h:number}>}}
   */
  getSelection() {
    return null;
  }

  /** Replace the annotation list; adapters paint overlays lazily. */
  setAnnotations(_annotations) {}

  /** Scroll to and briefly pulse an annotation. */
  flashAnnotation(_id) {}

  /** Effective zoom as an integer percentage. */
  getZoomPercent() {
    return 100;
  }
}

/* ------------------------------------------------------------------------- */
/* Registry                                                                  */
/* ------------------------------------------------------------------------- */

const factories = new Map();

/**
 * Register an adapter factory for a book format.
 * @param {"pdf"|"epub"|"cbz"|string} format
 * @param {(context:object)=>BaseReaderAdapter} factory
 */
export function registerAdapter(format, factory) {
  factories.set(String(format || "").toLowerCase(), factory);
}

export function hasAdapter(format) {
  return factories.has(String(format || "").toLowerCase());
}

/**
 * Instantiate the adapter for a book format. Unknown formats fall back to a
 * clearly-labelled placeholder so the shell never renders a blank viewport.
 */
export function createAdapter(format, context = {}) {
  const key = String(format || "").toLowerCase();
  const factory = factories.get(key);
  if (!factory) return new UnsupportedAdapter(context, key);
  return factory(context);
}

/**
 * Placeholder used by formats that are not implemented yet (Slice 4B). It
 * renders a friendly notice inside the viewport instead of throwing, so the
 * surrounding shell, status bar and preferences keep working.
 */
export class UnsupportedAdapter extends BaseReaderAdapter {
  constructor(context, format) {
    super(context);
    this.format = format || "unknown";
    this.container = null;
  }

  async open(container) {
    this.container = container;
    const label = this.format.toUpperCase();
    container.innerHTML = `
      <div class="reader-unsupported">
        <span class="reader-unsupported-badge">Slice 4B</span>
        <span class="reader-unsupported-title">The ${label} reader is on the way</span>
        <p class="reader-unsupported-text">
          The Okular-style shell is ready. Native ${label} rendering ships in the
          next slice — this book will open here once that adapter lands.
        </p>
        <a class="btn btn--secondary" href="index.html#/">Back to library</a>
      </div>`;
    this.emit("ready", { pageCount: 0, format: this.format });
  }

  async goTo() {}

  async next() {}

  async prev() {}

  getLocation() {
    return { location: "", locationType: "page", page: null, percentage: 0 };
  }

  getToc() {
    return [];
  }

  async getThumbnails() {
    return [];
  }

  async search() {
    return [];
  }

  getPageCount() {
    return 0;
  }

  destroy() {
    if (this.container) this.container.innerHTML = "";
    this.container = null;
    super.destroy();
  }
}
