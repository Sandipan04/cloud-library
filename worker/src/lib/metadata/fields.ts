/**
 * Canonical metadata field names for locks and proposal application.
 *
 * The Worker stores locks as JSON arrays. SQLite `ALTER ADD COLUMN` cannot add
 * a portable CHECK constraint for the array contents, so names are validated
 * here against this single allowlist.
 */

import { ApiError } from "../errors";

/** Every field the metadata center can compare, transfer or lock. */
export const BOOK_METADATA_FIELDS = [
  "cover",
  "title",
  "subtitle",
  "authors",
  "isbn",
  "publisher",
  "publishedDate",
  "language",
  "pageCount",
  "series",
  "seriesIndex",
  "description",
] as const;

export type BookMetadataField = (typeof BOOK_METADATA_FIELDS)[number];

export const BOOK_METADATA_FIELD_SET: ReadonlySet<string> = new Set(
  BOOK_METADATA_FIELDS,
);

export function isBookMetadataField(value: string): value is BookMetadataField {
  return BOOK_METADATA_FIELD_SET.has(value);
}

/** Drop unknown and duplicate names, preserving the first spelling/order. */
export function sanitizeLockedFields(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!isBookMetadataField(value) || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** Parse a stored `locked_fields` JSON array, tolerating malformed data. */
export function parseLockedFields(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return sanitizeLockedFields(
      parsed.filter((value): value is string => typeof value === "string"),
    );
  } catch {
    return [];
  }
}

/** Validate a caller-supplied lock list, rejecting unknown field names. */
export function validateLockedFields(
  values: readonly string[],
  field = "lockedFields",
): string[] {
  const unknown = [...new Set(values.filter((value) => !isBookMetadataField(value)))];
  if (unknown.length > 0) {
    throw new ApiError(
      422,
      "VALIDATION_ERROR",
      "One or more fields are invalid.",
      unknown.map((value) => ({
        field,
        message: `Unknown metadata field "${value}".`,
      })),
    );
  }
  return sanitizeLockedFields(values);
}
