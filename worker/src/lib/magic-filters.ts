/**
 * Magic shelf filter validation and compilation.
 *
 * Filters arrive as `{ match: "all" | "any", rules: [{ field, op, value }] }`
 * (flat rules only). This module validates that shape and compiles it into a
 * parameterized SQL boolean expression. It never concatenates caller-supplied
 * values into SQL — every literal becomes a bound parameter.
 */

import { z } from "zod";
import type {
  Env,
  MagicShelfField,
  MagicShelfFilter,
  MagicShelfOp,
  MagicShelfRow,
  MagicShelfRule,
} from "../types";
import { ApiError, validationError } from "./errors";
import { escapeLike, type ValidationDetail } from "./validation";

/** A single compiled rule: SQL boolean expression + its bound parameters. */
export interface CompiledFragment {
  sql: string;
  params: Array<string | number>;
}

/** A whole compiled filter: a grouped clause (no leading WHERE) + parameters. */
export interface CompiledMagicFilter {
  clause: string;
  params: Array<string | number>;
}

export const MAGIC_FILTER_MAX_RULES = 50;

const FORMAT_VALUES = new Set(["epub", "pdf", "cbz"]);
const PROGRESS_VALUES = new Set(["none", "in_progress", "finished"]);

const ALLOWED_OPS: Record<MagicShelfField, ReadonlySet<MagicShelfOp>> = {
  format: new Set<MagicShelfOp>(["eq", "neq", "in"]),
  tag: new Set<MagicShelfOp>(["eq", "neq", "contains", "in", "exists"]),
  libraryId: new Set<MagicShelfOp>(["eq", "neq", "in"]),
  series: new Set<MagicShelfOp>(["eq", "neq", "contains", "exists"]),
  author: new Set<MagicShelfOp>(["eq", "neq", "contains", "in", "exists"]),
  publisher: new Set<MagicShelfOp>(["eq", "neq", "contains", "exists"]),
  progress: new Set<MagicShelfOp>(["eq", "neq"]),
  hasCover: new Set<MagicShelfOp>(["isTrue", "isFalse", "eq", "neq", "exists"]),
  hasDescription: new Set<MagicShelfOp>(["isTrue", "isFalse", "eq", "neq", "exists"]),
  addedAfter: new Set<MagicShelfOp>(["gte", "eq", "neq"]),
  addedBefore: new Set<MagicShelfOp>(["lte", "eq", "neq"]),
};

/** Operators that do not read `value` at all. */
const VALUE_FREE_OPS = new Set<MagicShelfOp>(["isTrue", "isFalse", "exists"]);

/* ------------------------------------------------------------------------- */
/* Schema                                                                    */
/* ------------------------------------------------------------------------- */

const ruleSchema = z
  .object({
    field: z.enum([
      "format",
      "tag",
      "libraryId",
      "series",
      "author",
      "publisher",
      "progress",
      "hasCover",
      "hasDescription",
      "addedAfter",
      "addedBefore",
    ]),
    op: z.enum([
      "eq",
      "neq",
      "contains",
      "in",
      "gte",
      "lte",
      "isTrue",
      "isFalse",
      "exists",
    ]),
    value: z
      .union([
        z.string().max(500),
        z.number(),
        z.boolean(),
        z.null(),
        z.array(z.string().max(500)).max(100),
      ])
      .optional(),
    includeChildren: z.boolean().optional(),
  })
  .strict();

export const magicShelfFilterSchema = z
  .object({
    match: z.enum(["all", "any"]),
    rules: z.array(ruleSchema).max(MAGIC_FILTER_MAX_RULES),
  })
  .strict();

/* ------------------------------------------------------------------------- */
/* Validation                                                                */
/* ------------------------------------------------------------------------- */

function isValidEpochInput(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return false;
    return !Number.isNaN(Date.parse(trimmed)) || Number.isFinite(Number(trimmed));
  }
  return false;
}

function validateRule(rule: MagicShelfRule, index: number): ValidationDetail[] {
  const path = `rules.${index}`;
  const allowed = ALLOWED_OPS[rule.field];
  if (!allowed) {
    return [{ field: `${path}.field`, message: `Unknown filter field "${rule.field}".` }];
  }
  if (!allowed.has(rule.op)) {
    return [
      {
        field: `${path}.op`,
        message: `Operator "${rule.op}" cannot be used with field "${rule.field}".`,
      },
    ];
  }
  if (VALUE_FREE_OPS.has(rule.op)) return [];

  if (rule.op === "in") {
    const values = rule.value;
    if (!Array.isArray(values) || values.length === 0) {
      return [
        {
          field: `${path}.value`,
          message: 'Operator "in" requires a non-empty array of strings.',
        },
      ];
    }
    if (values.some((value) => typeof value !== "string" || value.trim() === "")) {
      return [
        {
          field: `${path}.value`,
          message: 'Operator "in" requires non-empty string values.',
        },
      ];
    }
    if (
      rule.field === "format" &&
      values.some((value) => !FORMAT_VALUES.has(value.toLowerCase()))
    ) {
      return [
        {
          field: `${path}.value`,
          message: 'Format values must be "epub", "pdf" or "cbz".',
        },
      ];
    }
    return [];
  }

  if (rule.field === "progress") {
    if (
      typeof rule.value !== "string" ||
      !PROGRESS_VALUES.has(rule.value.toLowerCase())
    ) {
      return [
        {
          field: `${path}.value`,
          message: 'Progress must be "none", "in_progress" or "finished".',
        },
      ];
    }
    return [];
  }

  if (rule.field === "hasCover" || rule.field === "hasDescription") {
    const value = rule.value;
    const isBoolean =
      value === true ||
      value === false ||
      value === "true" ||
      value === "false";
    if (!isBoolean) {
      return [
        {
          field: `${path}.value`,
          message: "Boolean filters require true or false.",
        },
      ];
    }
    return [];
  }

  if (rule.field === "addedAfter" || rule.field === "addedBefore") {
    if (!isValidEpochInput(rule.value)) {
      return [
        {
          field: `${path}.value`,
          message: "Date filters require an ISO-8601 date or epoch milliseconds.",
        },
      ];
    }
    return [];
  }

  if (typeof rule.value !== "string" || rule.value.trim() === "") {
    return [{ field: `${path}.value`, message: "A non-empty string value is required." }];
  }

  if (rule.field === "format" && !FORMAT_VALUES.has(rule.value.toLowerCase())) {
    return [
      {
        field: `${path}.value`,
        message: 'Format must be "epub", "pdf" or "cbz".',
      },
    ];
  }

  return [];
}

function validateSemantics(filter: MagicShelfFilter): ValidationDetail[] {
  return filter.rules.flatMap((rule, index) => validateRule(rule, index));
}

/** Validate untrusted `filter` input (request bodies) and return it typed. */
export function parseMagicShelfFilter(input: unknown): MagicShelfFilter {
  const result = magicShelfFilterSchema.safeParse(input);
  if (!result.success) {
    validationError(
      result.error.issues.map((issue) => ({
        field: issue.path.length ? issue.path.join(".") : "filter",
        message: issue.message,
      })),
    );
  }
  const filter = result.data as MagicShelfFilter;
  const details = validateSemantics(filter);
  if (details.length > 0) validationError(details);
  return filter;
}

/**
 * Parse a stored `filter_json`. Invalid/corrupt values fall back to the empty
 * filter so a single bad row cannot break shelf listing.
 */
export function parseStoredMagicFilter(raw: string): MagicShelfFilter {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = magicShelfFilterSchema.safeParse(parsed);
    if (!result.success) return { match: "all", rules: [] };
    const filter = result.data as MagicShelfFilter;
    if (validateSemantics(filter).length > 0) return { match: "all", rules: [] };
    return filter;
  } catch {
    return { match: "all", rules: [] };
  }
}

/* ------------------------------------------------------------------------- */
/* Value coercion (validated upstream, defensive here)                       */
/* ------------------------------------------------------------------------- */

function invalidValue(message: string): never {
  throw new ApiError(422, "VALIDATION_ERROR", message);
}

function strValue(rule: MagicShelfRule): string {
  if (typeof rule.value !== "string" || rule.value.trim() === "") {
    invalidValue(`Field "${rule.field}" requires a non-empty string value.`);
  }
  return rule.value.trim();
}

function listValue(rule: MagicShelfRule): string[] {
  if (
    !Array.isArray(rule.value) ||
    rule.value.length === 0 ||
    rule.value.some((value) => typeof value !== "string" || value.trim() === "")
  ) {
    invalidValue(`Field "${rule.field}" requires a non-empty array of strings.`);
  }
  return rule.value.map((value) => value.trim());
}

function boolValue(rule: MagicShelfRule): boolean {
  const value = rule.value;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  invalidValue(`Field "${rule.field}" requires a boolean value.`);
}

function epochValue(rule: MagicShelfRule): number {
  if (typeof rule.value === "number" && Number.isFinite(rule.value)) {
    return Math.round(rule.value);
  }
  if (typeof rule.value === "string") {
    const trimmed = rule.value.trim();
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return parsed;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return Math.round(numeric);
  }
  invalidValue(`Field "${rule.field}" requires a valid date or epoch timestamp.`);
}

function likePattern(value: string): string {
  return `%${escapeLike(value)}%`;
}

/* ------------------------------------------------------------------------- */
/* Rule compilers                                                            */
/* ------------------------------------------------------------------------- */

function compileFormat(rule: MagicShelfRule): CompiledFragment {
  if (rule.op === "in") {
    const values = listValue(rule).map((value) => value.toLowerCase());
    for (const value of values) {
      if (!FORMAT_VALUES.has(value)) {
        invalidValue('Format values must be "epub", "pdf" or "cbz".');
      }
    }
    return {
      sql: `b.format IN (${values.map(() => "?").join(",")})`,
      params: values,
    };
  }
  const value = strValue(rule).toLowerCase();
  if (!FORMAT_VALUES.has(value)) {
    invalidValue('Format must be "epub", "pdf" or "cbz".');
  }
  return {
    sql: rule.op === "neq" ? "b.format != ?" : "b.format = ?",
    params: [value],
  };
}

function compileTag(rule: MagicShelfRule): CompiledFragment {
  if (rule.op === "exists") {
    return {
      sql: "EXISTS (SELECT 1 FROM book_tags bt WHERE bt.book_id = b.id)",
      params: [],
    };
  }

  let condition: string;
  let params: string[];
  if (rule.op === "contains") {
    condition = "t.name LIKE ? ESCAPE '\\'";
    params = [likePattern(strValue(rule))];
  } else {
    const values = rule.op === "in" ? listValue(rule) : [strValue(rule)];
    condition = values
      .map(() => "(t.id = ? OR t.name = ? COLLATE NOCASE)")
      .join(" OR ");
    params = values.flatMap((value) => [value, value]);
  }

  const sql = `EXISTS (SELECT 1 FROM book_tags bt JOIN tags t ON t.id = bt.tag_id WHERE bt.book_id = b.id AND (${condition}))`;
  return { sql: rule.op === "neq" ? `NOT (${sql})` : sql, params };
}

function compileLibrary(rule: MagicShelfRule): CompiledFragment {
  const values = rule.op === "in" ? listValue(rule) : [strValue(rule)];
  const placeholders = values.map(() => "?").join(",");

  if (rule.op === "neq") {
    return {
      sql: `(b.library_id IS NULL OR b.library_id NOT IN (${placeholders}))`,
      params: [...values],
    };
  }

  if (rule.includeChildren) {
    return {
      sql: `(b.library_id IN (${placeholders}) OR b.library_id IN (SELECT id FROM libraries WHERE parent_id IN (${placeholders})))`,
      params: [...values, ...values],
    };
  }

  return {
    sql: `b.library_id IN (${placeholders})`,
    params: [...values],
  };
}

function compileTextColumn(column: string, rule: MagicShelfRule): CompiledFragment {
  switch (rule.op) {
    case "exists":
      return {
        sql: `(${column} IS NOT NULL AND length(trim(${column})) > 0)`,
        params: [],
      };
    case "contains":
      return {
        sql: `${column} LIKE ? ESCAPE '\\'`,
        params: [likePattern(strValue(rule))],
      };
    case "neq":
      return {
        sql: `(${column} IS NULL OR ${column} != ? COLLATE NOCASE)`,
        params: [strValue(rule)],
      };
    case "eq":
    default:
      return {
        sql: `${column} = ? COLLATE NOCASE`,
        params: [strValue(rule)],
      };
  }
}

function compileAuthor(rule: MagicShelfRule): CompiledFragment {
  if (rule.op === "exists") {
    return { sql: "json_array_length(b.authors) > 0", params: [] };
  }

  let condition: string;
  let params: string[];
  if (rule.op === "contains") {
    condition = "value LIKE ? ESCAPE '\\'";
    params = [likePattern(strValue(rule))];
  } else if (rule.op === "in") {
    const values = listValue(rule);
    condition = `value COLLATE NOCASE IN (${values.map(() => "?").join(",")})`;
    params = values;
  } else {
    condition = "value = ? COLLATE NOCASE";
    params = [strValue(rule)];
  }

  const sql = `EXISTS (SELECT 1 FROM json_each(b.authors) WHERE ${condition})`;
  return { sql: rule.op === "neq" ? `NOT (${sql})` : sql, params };
}

function compileProgress(rule: MagicShelfRule, userId: string): CompiledFragment {
  const value = strValue(rule).toLowerCase();
  const params: Array<string | number> = [userId];

  let sql: string;
  if (value === "none") {
    sql = `NOT EXISTS (SELECT 1 FROM reading_progress rp WHERE rp.book_id = b.id AND rp.user_id = ? AND rp.percentage > 0)`;
  } else if (value === "in_progress") {
    sql = `EXISTS (SELECT 1 FROM reading_progress rp WHERE rp.book_id = b.id AND rp.user_id = ? AND rp.percentage > 0 AND rp.percentage < 99.5)`;
  } else if (value === "finished") {
    sql = `EXISTS (SELECT 1 FROM reading_progress rp WHERE rp.book_id = b.id AND rp.user_id = ? AND rp.percentage >= 99.5)`;
  } else {
    invalidValue('Progress must be "none", "in_progress" or "finished".');
  }

  return { sql: rule.op === "neq" ? `NOT (${sql})` : sql, params };
}

function compileBoolean(
  presentSql: string,
  absentSql: string,
  rule: MagicShelfRule,
): CompiledFragment {
  if (rule.op === "exists" || rule.op === "isTrue") {
    return { sql: presentSql, params: [] };
  }
  if (rule.op === "isFalse") {
    return { sql: absentSql, params: [] };
  }
  return { sql: boolValue(rule) ? presentSql : absentSql, params: [] };
}

function compileDate(
  column: string,
  rule: MagicShelfRule,
  rangeOp: "gte" | "lte",
): CompiledFragment {
  const timestamp = epochValue(rule);
  const operator =
    rule.op === "eq" ? "=" : rule.op === "neq" ? "!=" : rangeOp === "gte" ? ">=" : "<=";
  return { sql: `${column} ${operator} ?`, params: [timestamp] };
}

function compileRule(rule: MagicShelfRule, userId: string): CompiledFragment {
  switch (rule.field) {
    case "format":
      return compileFormat(rule);
    case "tag":
      return compileTag(rule);
    case "libraryId":
      return compileLibrary(rule);
    case "series":
      return compileTextColumn("b.series", rule);
    case "publisher":
      return compileTextColumn("b.publisher", rule);
    case "author":
      return compileAuthor(rule);
    case "progress":
      return compileProgress(rule, userId);
    case "hasCover":
      return compileBoolean("b.cover_r2_key IS NOT NULL", "b.cover_r2_key IS NULL", rule);
    case "hasDescription":
      return compileBoolean(
        "(b.description IS NOT NULL AND length(trim(b.description)) > 0)",
        "(b.description IS NULL OR length(trim(b.description)) = 0)",
        rule,
      );
    case "addedAfter":
      return compileDate("b.created_at", rule, "gte");
    case "addedBefore":
      return compileDate("b.created_at", rule, "lte");
    default:
      invalidValue("Unsupported filter field.");
  }
}

/* ------------------------------------------------------------------------- */
/* Public compilation helpers                                                */
/* ------------------------------------------------------------------------- */

/** Compile a validated filter into a grouped SQL clause and bound parameters. */
export function compileMagicFilter(
  filter: MagicShelfFilter,
  userId: string,
): CompiledMagicFilter {
  const fragments = filter.rules.map((rule) => compileRule(rule, userId));
  if (fragments.length === 0) return { clause: "", params: [] };

  const joiner = filter.match === "any" ? " OR " : " AND ";
  const clause = `(${fragments.map((fragment) => `(${fragment.sql})`).join(joiner)})`;
  return { clause, params: fragments.flatMap((fragment) => fragment.params) };
}

/** Count books matching a filter for the given user (used for shelf counts). */
export async function countBooksForFilter(
  env: Env,
  userId: string,
  filter: MagicShelfFilter,
): Promise<number> {
  const compiled = compileMagicFilter(filter, userId);
  const sql = `SELECT COUNT(*) AS total FROM books b${
    compiled.clause ? ` WHERE ${compiled.clause}` : ""
  }`;
  const statement = env.DB.prepare(sql);
  const row = compiled.params.length
    ? await statement.bind(...compiled.params).first<{ total: number }>()
    : await statement.first<{ total: number }>();
  return row?.total ?? 0;
}

/** Load a magic shelf owned by the caller, or throw the standard 404. */
export async function loadOwnedMagicShelf(
  env: Env,
  userId: string,
  id: string,
): Promise<MagicShelfRow> {
  const row = await env.DB.prepare(
    "SELECT * FROM magic_shelves WHERE id = ? AND user_id = ?",
  )
    .bind(id, userId)
    .first<MagicShelfRow>();
  if (!row) {
    throw new ApiError(404, "MAGIC_SHELF_NOT_FOUND", "Magic shelf not found.");
  }
  return row;
}
