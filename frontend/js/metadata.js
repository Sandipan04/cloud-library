/**
 * metadata.js — client-side book metadata and cover extraction.
 *
 * Book files are NEVER parsed on the Worker. Everything here runs in the
 * browser: EPUB/CBZ are unzipped with fflate, PDFs are read with pdf.js, and
 * covers are re-encoded to a sane JPEG/WebP before they are uploaded to R2.
 *
 * The module also wraps the provider metadata API (Google Books, Open Library,
 * Hardcover) and the SSRF-safe cover proxy so the upload review UI can apply a
 * match with one click.
 */

import { metadataApi } from "./api.js";
import { loadFflate, loadPdfJs } from "./vendor.js";

/** Longest edge of an encoded cover. */
const MAX_COVER_DIMENSION = 1600;
/** Files larger than this skip the optional SHA-256 duplicate check. */
const HASH_LIMIT_BYTES = 96 * 1024 * 1024;

const FORMATS = {
  epub: { format: "epub", contentType: "application/epub+zip" },
  pdf: { format: "pdf", contentType: "application/pdf" },
  cbz: { format: "cbz", contentType: "application/vnd.comicbook+zip" },
};

const IMAGE_MIME = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  bmp: "image/bmp",
};

/* ------------------------------------------------------------------------- */
/* Public: file/format helpers                                               */
/* ------------------------------------------------------------------------- */

/**
 * Resolve the upload format + content type from a filename.
 * @param {string} filename
 * @returns {{format:"epub"|"pdf"|"cbz", contentType:string}|null}
 */
export function bookFormatFromFilename(filename) {
  const match = /\.([a-z0-9]+)$/i.exec(String(filename || "").trim());
  const ext = match ? match[1].toLowerCase() : "";
  return FORMATS[ext] || null;
}

/**
 * Normalize an ISBN-10/13, verifying its checksum the same way the Worker does
 * (so we never send an ISBN the API will reject).
 * @param {string} input
 * @returns {string|null}
 */
export function normalizeIsbn(input) {
  const value = String(input || "").replace(/[\s-]/g, "").toUpperCase();
  if (/^\d{9}[\dX]$/.test(value)) {
    let sum = 0;
    for (let i = 0; i < 9; i += 1) sum += (value.charCodeAt(i) - 48) * (10 - i);
    const check = value[9] === "X" ? 10 : value.charCodeAt(9) - 48;
    return (sum + check) % 11 === 0 ? value : null;
  }
  if (/^\d{13}$/.test(value)) {
    let sum = 0;
    for (let i = 0; i < 12; i += 1) {
      const digit = value.charCodeAt(i) - 48;
      sum += i % 2 === 0 ? digit : digit * 3;
    }
    const check = (10 - (sum % 10)) % 10;
    return check === value.charCodeAt(12) - 48 ? value : null;
  }
  return null;
}

/** Split a creator string into individual names. */
export function splitAuthors(value) {
  return String(value || "")
    .split(/\s*(?:;|&|\band\b)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

/* ------------------------------------------------------------------------- */
/* Public: extraction                                                        */
/* ------------------------------------------------------------------------- */

/**
 * Extract metadata and a cover from a book file.
 *
 * @param {File} file
 * @param {{onProgress?:(phase:string)=>void}} [options]
 * @returns {Promise<{
 *   format:"epub"|"pdf"|"cbz",
 *   contentType:string,
 *   meta:{title:string, subtitle:string|null, authors:string[], isbn:string|null,
 *         publisher:string|null, description:string|null, publishedDate:string|null,
 *         language:string|null, pageCount:number|null, series:string|null,
 *         seriesIndex:number|null},
 *   cover: Blob|null,
 *   fileHash: string|null,
 *   tagsHint: string[],
 *   warning: string|null
 * }>}
 */
export async function extractMetadata(file, options = {}) {
  const info = bookFormatFromFilename(file.name);
  if (!info) throw new Error("Only EPUB, PDF, and CBZ files are supported.");

  const buffer = await file.arrayBuffer();
  // Hash first: pdf.js may transfer/detach the buffer to its worker.
  const fileHash = await sha256Hex(buffer);

  const result = {
    format: info.format,
    contentType: info.contentType,
    meta: emptyMeta(file.name),
    cover: null,
    fileHash,
    tagsHint: [],
    warning: null,
  };

  try {
    if (info.format === "epub") await extractEpub(buffer, result, options);
    else if (info.format === "pdf") await extractPdf(buffer, result, options);
    else await extractCbz(buffer, result, options);
  } catch (error) {
    // A corrupt file should not block the upload: keep the filename-derived
    // title and let the reviewer fill in the rest manually.
    result.warning = error?.message || "Metadata could not be read from this file.";
  }

  finalize(result);
  return result;
}

/* ------------------------------------------------------------------------- */
/* EPUB                                                                      */
/* ------------------------------------------------------------------------- */

async function extractEpub(buffer, result, { onProgress } = {}) {
  onProgress?.("unzip");
  const { unzipSync } = await loadFflate();
  let entries;
  try {
    entries = unzipSync(new Uint8Array(buffer));
  } catch {
    throw new Error("This EPUB could not be opened.");
  }

  const lookup = buildZipLookup(entries);
  const containerBytes = readZipEntry(entries, lookup, "META-INF/container.xml");
  if (!containerBytes) throw new Error("This EPUB is missing its container.xml.");

  const container = parseXml(decodeText(containerBytes));
  const rootfile = allElements(container, "rootfile")[0];
  const opfPath = rootfile?.getAttribute("full-path");
  if (!opfPath) throw new Error("This EPUB is missing its package file.");

  const opfBytes = readZipEntry(entries, lookup, opfPath);
  if (!opfBytes) throw new Error("This EPUB's package file could not be read.");

  const opf = parseXml(decodeText(opfBytes));
  if (!opf) throw new Error("This EPUB's package file is not valid XML.");

  const meta = result.meta;
  meta.title = firstText(opf, "title") || meta.title;
  const creators = allTexts(opf, "creator");
  if (creators.length) meta.authors = creators;
  meta.publisher = firstText(opf, "publisher") || null;
  meta.description = cleanDescription(firstText(opf, "description"));
  meta.language = firstText(opf, "language") || null;
  meta.publishedDate = normalizeDate(firstText(opf, "date"));

  for (const el of allElements(opf, "identifier")) {
    const isbn = normalizeIsbn(el.textContent);
    if (isbn) {
      meta.isbn = isbn;
      break;
    }
  }

  const subjects = allTexts(opf, "subject");
  if (subjects.length) result.tagsHint = subjects;

  const calibreSeries = metaContent(opf, "calibre:series");
  if (calibreSeries) meta.series = calibreSeries;
  const calibreIndex = metaContent(opf, "calibre:series_index");
  if (calibreIndex) meta.seriesIndex = floatOrNull(calibreIndex);

  // EPUB3 collection metadata.
  for (const el of allElements(opf, "meta")) {
    const property = el.getAttribute("property");
    if (property === "belongs-to-collection" && !meta.series) {
      meta.series = (el.textContent || "").trim() || null;
    }
    if (property === "group-position" && meta.seriesIndex == null) {
      meta.seriesIndex = floatOrNull(el.textContent);
    }
  }

  onProgress?.("cover");
  const coverPath = findEpubCoverPath(opf, opfPath, entries, lookup);
  if (coverPath) {
    const bytes = readZipEntry(entries, lookup, coverPath);
    if (bytes) {
      const type = imageMimeFromPath(coverPath) || "image/jpeg";
      result.cover = await encodeCoverBlob(new Blob([bytes], { type })).catch(() => null);
    }
  }
}

function findEpubCoverPath(opf, opfPath, entries, lookup) {
  const baseDir = dirname(opfPath);
  const items = allElements(opf, "item");
  const byId = new Map(items.map((el) => [el.getAttribute("id"), el]));
  const candidates = [];

  const coverMeta = metaContent(opf, "cover");
  if (coverMeta && byId.has(coverMeta)) {
    candidates.push(resolveZipPath(baseDir, byId.get(coverMeta).getAttribute("href")));
  }

  const coverItem = items.find((el) =>
    (el.getAttribute("properties") || "").split(/\s+/).includes("cover-image"),
  );
  if (coverItem) candidates.push(resolveZipPath(baseDir, coverItem.getAttribute("href")));

  const guideRef = allElements(opf, "reference").find(
    (el) => (el.getAttribute("type") || "").toLowerCase() === "cover",
  );
  if (guideRef) {
    const resolved = resolveZipPath(baseDir, guideRef.getAttribute("href"));
    if (isImagePath(resolved)) {
      candidates.push(resolved);
    } else {
      // The guide often points at an XHTML wrapper — pull its first <img src>.
      const pageBytes = readZipEntry(entries, lookup, resolved);
      if (pageBytes) {
        const match = /<img[^>]+src\s*=\s*["']([^"']+)["']/i.exec(decodeText(pageBytes));
        if (match) candidates.push(resolveZipPath(dirname(resolved), match[1]));
      }
    }
  }

  for (const path of candidates) {
    if (path && readZipEntry(entries, lookup, path)) return path;
  }

  const firstImage = items.find((el) =>
    (el.getAttribute("media-type") || "").startsWith("image/"),
  );
  if (firstImage) {
    const path = resolveZipPath(baseDir, firstImage.getAttribute("href"));
    if (readZipEntry(entries, lookup, path)) return path;
  }
  return null;
}

/* ------------------------------------------------------------------------- */
/* PDF                                                                       */
/* ------------------------------------------------------------------------- */

async function extractPdf(buffer, result, { onProgress } = {}) {
  onProgress?.("pdf");
  const pdfjs = await loadPdfJs();
  let doc;
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false }).promise;
  } catch {
    throw new Error("This PDF could not be opened.");
  }

  try {
    result.meta.pageCount = Number.isFinite(doc.numPages) ? doc.numPages : null;

    const metadata = await doc.getMetadata().catch(() => null);
    const info = metadata?.info || {};
    if (info.Title) result.meta.title = String(info.Title).trim() || result.meta.title;
    if (info.Author) {
      const authors = splitAuthors(info.Author);
      if (authors.length) result.meta.authors = authors;
    }
    if (info.Subject) result.meta.description = cleanDescription(info.Subject);
    if (info.Keywords) {
      result.tagsHint = String(info.Keywords)
        .split(/[,;]/)
        .map((tag) => tag.trim())
        .filter(Boolean);
    }
    result.meta.publishedDate = parsePdfDate(info.CreationDate || info.ModDate);

    onProgress?.("cover");
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(2.5, Math.max(1, MAX_COVER_DIMENSION / Math.max(base.width, base.height)));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
      result.cover = await encodeCanvas(canvas).catch(() => null);
    }
    page.cleanup?.();
  } finally {
    await doc.destroy?.();
  }
}

/* ------------------------------------------------------------------------- */
/* CBZ                                                                       */
/* ------------------------------------------------------------------------- */

async function extractCbz(buffer, result, { onProgress } = {}) {
  onProgress?.("unzip");
  const { unzipSync } = await loadFflate();
  let entries;
  try {
    entries = unzipSync(new Uint8Array(buffer));
  } catch {
    throw new Error("This CBZ could not be opened.");
  }

  const lookup = buildZipLookup(entries);
  const comicBytes =
    readZipEntry(entries, lookup, "ComicInfo.xml") || readEntryByBasename(entries, "comicinfo.xml");
  if (comicBytes) {
    const doc = parseXml(decodeText(comicBytes));
    const meta = result.meta;
    const series = firstText(doc, "Series");
    const title = firstText(doc, "Title");
    const number = firstText(doc, "Number");
    if (number) meta.seriesIndex = floatOrNull(number);
    if (series) {
      meta.series = series;
      meta.title = `${series}${number ? ` #${number}` : ""}${
        title && title.toLowerCase() !== series.toLowerCase() ? `: ${title}` : ""
      }`;
    } else if (title) {
      meta.title = title;
    }

    const writer = firstText(doc, "Writer");
    if (writer) {
      const authors = writer
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
      if (authors.length) meta.authors = authors;
    }
    meta.publisher = firstText(doc, "Publisher") || null;
    meta.description = cleanDescription(firstText(doc, "Summary"));
    const year = firstText(doc, "Year");
    const month = firstText(doc, "Month");
    const day = firstText(doc, "Day");
    if (year) meta.publishedDate = normalizeDate([year, month, day].filter(Boolean).join("-"));
    const pages = firstText(doc, "PageCount");
    if (pages) meta.pageCount = intOrNull(pages);
  }

  const imageKeys = Object.keys(entries)
    .filter((key) => !/(^|\/)__MACOSX\//.test(key) && isImagePath(key))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));

  if (!result.meta.pageCount && imageKeys.length) result.meta.pageCount = imageKeys.length;

  if (imageKeys.length) {
    onProgress?.("cover");
    const first = imageKeys[0];
    const type = imageMimeFromPath(first) || "image/jpeg";
    result.cover = await encodeCoverBlob(new Blob([entries[first]], { type })).catch(() => null);
  }
}

/* ------------------------------------------------------------------------- */
/* Cover encoding                                                            */
/* ------------------------------------------------------------------------- */

/**
 * Decode, resize (longest edge ≤ maxSize) and re-encode an image blob as WebP
 * (falling back to JPEG). Keeps cover uploads inside the Worker's limits.
 *
 * @param {Blob} blob
 * @param {{maxSize?:number}} [options]
 * @returns {Promise<Blob>}
 */
export async function encodeCoverBlob(blob, { maxSize = MAX_COVER_DIMENSION } = {}) {
  if (typeof createImageBitmap === "function") {
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(blob);
    } catch {
      bitmap = null;
    }
    if (bitmap) {
      try {
        return await encodeDimensions(
          bitmap.width,
          bitmap.height,
          (ctx, width, height) => ctx.drawImage(bitmap, 0, 0, width, height),
          maxSize,
        );
      } finally {
        bitmap.close?.();
      }
    }
  }

  const url = URL.createObjectURL(blob);
  try {
    const image = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Could not decode the cover image."));
      img.src = url;
    });
    return await encodeDimensions(
      image.naturalWidth || image.width,
      image.naturalHeight || image.height,
      (ctx, width, height) => ctx.drawImage(image, 0, 0, width, height),
      maxSize,
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Re-encode an already-rendered canvas as a cover. */
export async function encodeCanvas(canvas, { maxSize = MAX_COVER_DIMENSION } = {}) {
  return encodeDimensions(
    canvas.width,
    canvas.height,
    (ctx, width, height) => ctx.drawImage(canvas, 0, 0, width, height),
    maxSize,
  );
}

async function encodeDimensions(width, height, draw, maxSize) {
  if (!width || !height) throw new Error("The cover image has no dimensions.");
  const ratio = Math.min(1, maxSize / Math.max(width, height));
  const targetWidth = Math.max(1, Math.round(width * ratio));
  const targetHeight = Math.max(1, Math.round(height * ratio));

  const canvas = document.createElement("canvas");
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not prepare the cover canvas.");

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  // White matte so transparent PNGs do not turn black in JPEG fallback.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  draw(ctx, targetWidth, targetHeight);

  return canvasToBlob(canvas);
}

async function canvasToBlob(canvas) {
  const webp = await toBlob(canvas, "image/webp", 0.85);
  if (webp && webp.type === "image/webp") return webp;
  const jpeg = await toBlob(canvas, "image/jpeg", 0.85);
  if (jpeg) return jpeg;
  throw new Error("Could not encode the cover image.");
}

function toBlob(canvas, type, quality) {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), type, quality);
    } catch {
      resolve(null);
    }
  });
}

/* ------------------------------------------------------------------------- */
/* Provider metadata                                                         */
/* ------------------------------------------------------------------------- */

/**
 * Look up a book by ISBN across the configured providers.
 * @param {string} isbn
 * @param {{refresh?:boolean}} [options]
 */
export async function fetchIsbnMetadata(isbn, { refresh = false } = {}) {
  const { data } = await metadataApi.isbn(isbn, { refresh });
  return {
    merged: data.merged || null,
    results: Array.isArray(data.results) ? data.results : [],
    providers: normalizeProviders(data.providers),
  };
}

/**
 * Free-text / title+author search across providers.
 * @param {{title?:string, author?:string, q?:string, isbn?:string, limit?:number}} query
 */
export async function searchMetadata(query) {
  const { data } = await metadataApi.search(query);
  return {
    results: Array.isArray(data.results) ? data.results : [],
    providers: normalizeProviders(data.providers),
  };
}

/**
 * Keep the provider-status payload intact. Newer Workers return a keyed map
 * (`{ [id]: { label, status, count, error } }`); older ones returned an array
 * of `{ provider, ok, count, error }`. Both are passed through unchanged.
 */
function normalizeProviders(value) {
  return value && typeof value === "object" ? value : {};
}

/** Same-origin proxy URL for a provider cover. */
export function proxiedCoverUrl(src) {
  return metadataApi.coverUrl(src);
}

/**
 * Download a provider cover through the proxy and normalize it into an
 * uploadable JPEG/WebP blob.
 * @param {string} src provider cover URL
 * @returns {Promise<Blob>}
 */
export async function fetchProviderCover(src) {
  const response = await fetch(proxiedCoverUrl(src), { credentials: "include" });
  if (!response.ok) throw new Error("Could not fetch the cover image.");
  const blob = await response.blob();
  return encodeCoverBlob(blob);
}

/**
 * Flatten a provider result into the field shape used by the review table.
 * @param {object} result NormalizedMetadataDto
 */
export function metadataFieldsFromResult(result) {
  return {
    title: result?.title || "",
    subtitle: result?.subtitle || "",
    authors: Array.isArray(result?.authors) ? result.authors.filter(Boolean) : [],
    isbn: normalizeIsbn(result?.isbn) || "",
    publisher: result?.publisher || "",
    description: result?.description || "",
    publishedDate: result?.publishedDate || "",
    language: result?.language || "",
    pageCount: Number.isFinite(result?.pageCount) ? result.pageCount : null,
    series: result?.series || "",
    seriesIndex: Number.isFinite(result?.seriesIndex) ? result.seriesIndex : null,
    coverUrl: result?.coverUrl || "",
    provider: result?.provider || "manual",
    providerId: result?.providerId ?? null,
  };
}

/** Human-readable provider name. */
export function providerLabel(provider) {
  switch (provider) {
    case "google_books":
      return "Google Books";
    case "open_library":
      return "Open Library";
    case "hardcover":
      return "Hardcover";
    case "crossref":
      return "Crossref";
    case "openalex":
      return "OpenAlex";
    case "gutendex":
      return "Gutendex";
    case "loc":
      return "Library of Congress";
    default:
      return "Manual";
  }
}

/* ------------------------------------------------------------------------- */
/* Small helpers                                                             */
/* ------------------------------------------------------------------------- */

function emptyMeta(filename) {
  return {
    title: fileBaseName(filename),
    subtitle: null,
    authors: [],
    isbn: null,
    publisher: null,
    description: null,
    publishedDate: null,
    language: null,
    pageCount: null,
    series: null,
    seriesIndex: null,
  };
}

function finalize(result) {
  const meta = result.meta;
  meta.title = String(meta.title || "").trim() || fileBaseName("book");
  meta.authors = (meta.authors || []).map((name) => String(name).trim()).filter(Boolean).slice(0, 50);
  meta.isbn = normalizeIsbn(meta.isbn) || null;
  for (const key of ["subtitle", "publisher", "description", "publishedDate", "language", "series"]) {
    const value = String(meta[key] || "").trim();
    meta[key] = value || null;
  }
  meta.pageCount = intOrNull(meta.pageCount);
  meta.seriesIndex = floatOrNull(meta.seriesIndex);
  result.tagsHint = Array.from(
    new Set((result.tagsHint || []).map((tag) => String(tag).trim()).filter(Boolean)),
  ).slice(0, 8);
}

function fileBaseName(filename) {
  const base = String(filename || "book").replace(/\.[a-z0-9]+$/i, "");
  return base.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim() || "Untitled";
}

async function sha256Hex(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength > HASH_LIMIT_BYTES) return null;
  if (!globalThis.crypto?.subtle) return null;
  try {
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

function buildZipLookup(entries) {
  const map = new Map();
  for (const key of Object.keys(entries)) {
    const normalized = key.replace(/\\/g, "/").replace(/^\.\//, "");
    map.set(normalized.toLowerCase(), key);
    try {
      map.set(decodeURIComponent(normalized).toLowerCase(), key);
    } catch {
      /* malformed escape — keep the raw key only */
    }
  }
  return map;
}

function readEntryByBasename(entries, basename) {
  const target = String(basename).toLowerCase();
  const key = Object.keys(entries).find((name) => {
    const parts = name.replace(/\\/g, "/").split("/");
    return (parts[parts.length - 1] || "").toLowerCase() === target;
  });
  return key ? entries[key] : null;
}

function readZipEntry(entries, lookup, path) {
  if (!path) return null;
  const normalized = String(path)
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  if (entries[normalized]) return entries[normalized];

  const direct = lookup.get(normalized.toLowerCase());
  if (direct && entries[direct]) return entries[direct];

  try {
    const decoded = decodeURIComponent(normalized);
    const key = lookup.get(decoded.toLowerCase());
    if (key && entries[key]) return entries[key];
  } catch {
    /* ignore */
  }
  return null;
}

function resolveZipPath(baseDir, href) {
  const raw = String(href || "").split("#")[0].split("?")[0];
  if (!raw) return "";
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    /* keep raw */
  }
  const combined = decoded.startsWith("/")
    ? decoded.slice(1)
    : `${baseDir ? `${baseDir}/` : ""}${decoded}`;
  const out = [];
  for (const part of combined.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

function dirname(path) {
  const normalized = String(path || "").replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index === -1 ? "" : normalized.slice(0, index);
}

function isImagePath(path) {
  return /\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(String(path || ""));
}

function imageMimeFromPath(path) {
  const match = /\.([a-z0-9]+)$/i.exec(String(path || ""));
  return match ? IMAGE_MIME[match[1].toLowerCase()] || "" : "";
}

function decodeText(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return "";
  }
}

function parseXml(text) {
  if (!text) return null;
  try {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    if (!doc || doc.querySelector("parsererror")) return null;
    return doc;
  } catch {
    return null;
  }
}

function allElements(doc, localName) {
  if (!doc) return [];
  try {
    const namespaced = doc.getElementsByTagNameNS("*", localName);
    if (namespaced && namespaced.length) return Array.from(namespaced);
  } catch {
    /* fall through */
  }
  return Array.from(doc.getElementsByTagName(localName) || []);
}

function firstText(doc, localName) {
  const el = allElements(doc, localName)[0];
  return el ? String(el.textContent || "").trim() : "";
}

function allTexts(doc, localName) {
  return allElements(doc, localName)
    .map((el) => String(el.textContent || "").trim())
    .filter(Boolean);
}

function metaContent(doc, name) {
  const el = allElements(doc, "meta").find((node) => node.getAttribute("name") === name);
  return el ? String(el.getAttribute("content") || "").trim() : "";
}

function cleanDescription(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  // OPF descriptions frequently contain inline HTML; flatten it to plain text.
  const stripped = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return stripped || null;
}

function normalizeDate(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const iso = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(text);
  if (iso) {
    const [, year, month, day] = iso;
    if (month && day) return `${year}-${month}-${day}`;
    if (month) return `${year}-${month}`;
    return year;
  }
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return null;
}

function parsePdfDate(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const match = /^(?:D:)?(\d{4})(\d{2})?(\d{2})?/.exec(text);
  if (!match) return normalizeDate(text);
  const [, year, month, day] = match;
  if (month && day && month !== "00" && day !== "00") return `${year}-${month}-${day}`;
  if (month && month !== "00") return `${year}-${month}`;
  return year;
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
