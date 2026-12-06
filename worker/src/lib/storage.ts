/** Book file and cover storage-key helpers. */

import type { BookFormat } from "../types";

export const BOOK_CONTENT_TYPES: Record<BookFormat, readonly string[]> = {
  epub: ["application/epub+zip"],
  pdf: ["application/pdf"],
  cbz: [
    "application/vnd.comicbook+zip",
    "application/x-cbz",
    "application/zip",
  ],
};

/** Map an image content type to the extension used in its R2 key. */
export const COVER_CONTENT_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

/** Normalize a content type by dropping parameters and lowercasing. */
export function normalizeContentType(value: string): string {
  return value.split(";")[0]!.trim().toLowerCase();
}

export function fileExtension(filename: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(filename.trim());
  return match ? match[1]!.toLowerCase() : "";
}

export function bookFormatFromFilename(filename: string): BookFormat | null {
  switch (fileExtension(filename)) {
    case "epub":
      return "epub";
    case "pdf":
      return "pdf";
    case "cbz":
      return "cbz";
    default:
      return null;
  }
}

export function isAllowedBookContentType(
  format: BookFormat,
  contentType: string,
): boolean {
  return BOOK_CONTENT_TYPES[format].includes(normalizeContentType(contentType));
}

export function coverExtension(contentType: string): string | null {
  return COVER_CONTENT_TYPES[normalizeContentType(contentType)] ?? null;
}

export function bookObjectKey(bookId: string, format: BookFormat): string {
  return `library/books/${bookId}/original.${format}`;
}

export function coverObjectKey(bookId: string, extension: string): string {
  return `library/covers/${bookId}.${extension}`;
}

/** Object key for a lazily-managed author portrait image. */
export function authorPhotoObjectKey(authorId: string, extension: string): string {
  return `library/authors/${authorId}/photo.${extension}`;
}

/** Derive a book format from an object key like `.../original.epub`. */
export function bookFormatFromKey(key: string): BookFormat | null {
  const ext = fileExtension(key);
  return ext === "epub" || ext === "pdf" || ext === "cbz" ? ext : null;
}
