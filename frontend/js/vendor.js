/**
 * vendor.js — lazily load the two browser-only libraries that power Slice 3B.
 *
 * Both packages are fetched from an ESM CDN on first use (no build step, no
 * vendored bundles) and the import promises are cached, so a batch of 50 files
 * downloads the module once. Callers get a friendly error when the CDN cannot
 * be reached instead of a blank modal.
 */

const FFLATE_URL = "https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/index.mjs";

// pdf.js ships an ESM build plus a matching worker. Keep both pinned together.
const PDFJS_VERSION = "4.4.168";
const PDFJS_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`;
const PDFJS_WORKER_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`;

// foliate-js is only distributed from its GitHub repo (no npm package). The
// entry module registers the `<foliate-view>` custom element as a side effect,
// so we race the two common default branch names and wait for that definition.
const FOLIATE_URLS = [
  "https://cdn.jsdelivr.net/gh/johnfactotum/foliate-js@main/view.js",
  "https://cdn.jsdelivr.net/gh/johnfactotum/foliate-js@master/view.js",
];
const FOLIATE_DEFINE_TIMEOUT = 15000;

let fflatePromise = null;
let pdfjsPromise = null;
let foliatePromise = null;

/**
 * Load fflate (zip read + streaming zip write).
 * @returns {Promise<{unzipSync:Function, Zip:Function, ZipPassThrough:Function}>}
 */
export function loadFflate() {
  if (!fflatePromise) {
    fflatePromise = import(FFLATE_URL).catch((error) => {
      fflatePromise = null;
      console.error("[vendor] fflate failed to load", error);
      throw new Error("Could not load the ZIP library. Check your connection and try again.");
    });
  }
  return fflatePromise;
}

/**
 * Load pdf.js and point it at the matching worker build.
 * @returns {Promise<{getDocument:Function, GlobalWorkerOptions:object}>}
 */
/**
 * Load foliate-js and resolve once `<foliate-view>` has been registered.
 * @returns {Promise<CustomElementConstructor>}
 */
export function loadFoliate() {
  if (!foliatePromise) {
    foliatePromise = (async () => {
      if (typeof window === "undefined" || !window.customElements) {
        throw new Error("The EPUB engine can only run in the browser.");
      }
      const existing = window.customElements.get("foliate-view");
      if (existing) return existing;

      let lastError = null;
      for (const url of FOLIATE_URLS) {
        try {
          await import(/* @vite-ignore */ url);
          const ctor = await Promise.race([
            window.customElements.whenDefined("foliate-view"),
            new Promise((_, reject) =>
              window.setTimeout(
                () => reject(new Error("foliate-js did not register <foliate-view>.")),
                FOLIATE_DEFINE_TIMEOUT,
              ),
            ),
          ]);
          if (ctor) return ctor;
        } catch (error) {
          lastError = error;
        }
      }

      const reason = lastError?.message ? ` (${lastError.message})` : "";
      throw new Error(`Could not load the EPUB engine${reason}.`);
    })().catch((error) => {
      foliatePromise = null;
      console.error("[vendor] foliate-js failed to load", error);
      throw new Error("Could not load the EPUB engine. Check your connection and try again.");
    });
  }
  return foliatePromise;
}

/**
 * Load pdf.js and point it at the matching worker build.
 * @returns {Promise<{getDocument:Function, GlobalWorkerOptions:object}>}
 */
export function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(PDFJS_URL)
      .then((module) => {
        // The ESM build exposes named exports; some CDN wrappers nest them
        // under `default`, so tolerate both shapes.
        const pdfjs = module?.getDocument ? module : module?.default;
        if (!pdfjs?.getDocument) {
          throw new Error("pdf.js did not expose getDocument().");
        }
        if (pdfjs.GlobalWorkerOptions) {
          pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
        }
        return pdfjs;
      })
      .catch((error) => {
        pdfjsPromise = null;
        console.error("[vendor] pdf.js failed to load", error);
        throw new Error("Could not load the PDF library. Check your connection and try again.");
      });
  }
  return pdfjsPromise;
}
