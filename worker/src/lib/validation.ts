/**
 * Request parsing and field validation helpers.
 *
 * Every schema is `.strict()` so unknown write fields are rejected. Query
 * strings are parsed separately because they always arrive as strings.
 */

import { z, ZodError, type ZodTypeAny } from "zod";
import type { AppContext } from "../types";
import { passwordByteLength } from "./crypto";
import { ApiError, validationError } from "./errors";

/* ------------------------------------------------------------------------- */
/* Parsing                                                                   */
/* ------------------------------------------------------------------------- */

export interface ValidationDetail {
  field: string;
  message: string;
}

export function zodDetails(error: ZodError): ValidationDetail[] {
  return error.issues.map((issue) => ({
    field: issue.path.length ? issue.path.join(".") : "body",
    message: issue.message,
  }));
}

function parseOrThrow<T>(schema: ZodTypeAny, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) validationError(zodDetails(result.error));
  return result.data as T;
}

/** Parse and validate a JSON request body, mapping failures to 422. */
export async function readJson<T>(c: AppContext, schema: ZodTypeAny): Promise<T> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON.");
  }
  return parseOrThrow<T>(schema, body);
}

/** Parse the query string, dropping empty values so defaults apply. */
export function readQuery<T>(c: AppContext, schema: ZodTypeAny): T {
  const raw: Record<string, string> = {};
  for (const [key, value] of new URL(c.req.url).searchParams) {
    if (value !== "") raw[key] = value;
  }
  return parseOrThrow<T>(schema, raw);
}

/* ------------------------------------------------------------------------- */
/* Primitive schemas                                                         */
/* ------------------------------------------------------------------------- */

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email("Must be a valid email address.")
  .max(254, "Must be 254 characters or fewer.");

export const passwordSchema = z.string().superRefine((value, ctx) => {
  const bytes = passwordByteLength(value);
  if (bytes < 12 || bytes > 256) {
    ctx.addIssue({
      code: "custom",
      message: "Password must be between 12 and 256 bytes.",
    });
  }
});

export const displayNameSchema = z
  .string()
  .trim()
  .min(1, "Display name is required.")
  .max(80, "Must be 80 characters or fewer.");

export const uuidSchema = z.string().uuid("Must be a valid UUID.");

export const roleSchema = z.enum(["admin", "user"]);
export const bookFormatSchema = z.enum(["epub", "pdf", "cbz"]);
export const shellThemeSchema = z.enum(["light", "dark", "system"]);
export const readerThemeSchema = z.enum(["light", "sepia", "dark"]);

export const optionalText = (max: number) =>
  z.string().trim().max(max).nullable().optional();

/* ------------------------------------------------------------------------- */
/* Domain schemas                                                            */
/* ------------------------------------------------------------------------- */

export const readerSettingsPatchSchema = z
  .object({
    theme: readerThemeSchema.optional(),
    fontSize: z.number().int().min(50).max(300).optional(),
    lineHeight: z.number().min(1).max(3).optional(),
    fontFamily: z.enum(["publisher", "serif", "sans", "dyslexic"]).optional(),
    pageFlow: z.enum(["paginated", "scrolled"]).optional(),
    spread: z.enum(["auto", "single", "double"]).optional(),
    zoom: z.number().min(0.25).max(5).optional(),
    fitMode: z.enum(["width", "page", "none"]).optional(),
    sidebarTab: z
      .enum(["contents", "thumbnails", "bookmarks", "annotations"])
      .optional(),
    sidebarWidth: z.number().int().min(240).max(420).optional(),
    sidebarOpen: z.boolean().optional(),
  })
  .strict();

export const dashboardLayoutPatchSchema = z
  .object({
    order: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    hidden: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  })
  .strict();

export const userSettingsPatchSchema = z
  .object({
    theme: shellThemeSchema.optional(),
    reader: readerSettingsPatchSchema.optional(),
    ui: z
      .object({
        dashboard: dashboardLayoutPatchSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const isbnSchema = z
  .string()
  .trim()
  .nullable()
  .optional()
  .superRefine((value, ctx) => {
    if (value === null || value === undefined) return;
    if (normalizeIsbn(value) === null) {
      ctx.addIssue({ code: "custom", message: "Must be a valid ISBN-10 or ISBN-13." });
    }
  })
  .transform((value) => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    return normalizeIsbn(value);
  });

export const bookListQuerySchema = z
  .object({
    q: z.string().trim().max(200).optional(),
    shelfId: z.string().uuid("shelfId must be a valid UUID.").optional(),
    magicShelfId: z
      .string()
      .uuid("magicShelfId must be a valid UUID.")
      .optional(),
    libraryId: z.string().uuid("libraryId must be a valid UUID.").optional(),
    includeChildren: z.enum(["true", "false", "1", "0"]).optional(),
    tag: z.string().trim().max(100).optional(),
    format: z.string().optional(),
    series: z.string().trim().max(300).optional(),
    sort: z
      .enum(["added", "title", "author", "last_read", "file_size", "series_index"])
      .optional(),
    order: z.enum(["asc", "desc"]).optional(),
    page: z.coerce.number().int().min(1).optional(),
    per_page: z.coerce.number().int().min(1).max(100).optional(),
    progress: z.enum(["true", "false", "1", "0"]).optional(),
    missingCover: z.enum(["true", "false", "1", "0"]).optional(),
    missingDescription: z.enum(["true", "false", "1", "0"]).optional(),
  });

export const shelfBooksQuerySchema = z
  .object({
    q: z.string().trim().max(200).optional(),
    sort: z
      .enum(["added", "title", "author", "last_read", "file_size", "series_index"])
      .optional(),
    order: z.enum(["asc", "desc"]).optional(),
    page: z.coerce.number().int().min(1).optional(),
    per_page: z.coerce.number().int().min(1).max(100).optional(),
  });

export const dispositionSchema = z.enum(["attachment", "inline"]);

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/** Escape `%`, `_` and `\` for use inside a SQL LIKE pattern. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** De-duplicate strings case-insensitively while keeping the first spelling. */
export function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const value of values) {
    const key = value.toLowerCase();
    if (!seen.has(key)) seen.set(key, value);
  }
  return [...seen.values()];
}

/** Normalize an ISBN-10/ISBN-13 (strip separators, verify checksum). */
export function normalizeIsbn(input: string): string | null {
  const value = input.replace(/[\s-]/g, "").toUpperCase();
  if (/^\d{9}[\dX]$/.test(value)) {
    let sum = 0;
    for (let i = 0; i < 9; i++) {
      sum += (value.charCodeAt(i) - 48) * (10 - i);
    }
    const check = value[9] === "X" ? 10 : value.charCodeAt(9) - 48;
    return (sum + check) % 11 === 0 ? value : null;
  }
  if (/^\d{13}$/.test(value)) {
    let sum = 0;
    for (let i = 0; i < 12; i++) {
      const digit = value.charCodeAt(i) - 48;
      sum += i % 2 === 0 ? digit : digit * 3;
    }
    const check = (10 - (sum % 10)) % 10;
    return check === value.charCodeAt(12) - 48 ? value : null;
  }
  return null;
}

/** Remove path separators and control characters from a filename. */
export function sanitizeFilename(name: string, fallback = "file"): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  const clipped = cleaned.slice(0, 180);
  return clipped.length ? clipped : fallback;
}

/** ASCII-only fallback for the `filename=` half of Content-Disposition. */
export function asciiFilename(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_");
}

export function slugLocalPart(email: string): string {
  const local = email.split("@")[0] ?? "";
  const cleaned = local.replace(/[^a-zA-Z0-9._-]/g, "").trim();
  return (cleaned || "Library Owner").slice(0, 80);
}

export { z };
