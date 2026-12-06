/**
 * Shared metadata provider plumbing.
 *
 * HTTP helpers (timeout + retry), text normalization, scoring, de-duplication,
 * merging and the per-provider runner. Provider plugins import these helpers so
 * a single provider implementation stays tiny.
 */

import type { NormalizedMetadataDto, ProviderId } from "../../types";
import type { MetadataProvider, MetadataQuery, ProviderResponse } from "./types";
import { uniqueStrings } from "../validation";

/**
 * Outbound User-Agent for metadata provider requests.
 *
 * Public APIs (Crossref, OpenAlex, Google Books, ...) prefer a descriptive
 * identifier and a contact address so calls land in their "polite" pools. The
 * value defaults to `CloudLibrary/1.0` and can be overridden per deployment via
 * `METADATA_USER_AGENT`, or have a contact address appended via
 * `METADATA_CONTACT_EMAIL` (see `worker/.dev.vars.example`).
 */
export const DEFAULT_USER_AGENT = "CloudLibrary/1.0";

export interface MetadataUserAgentEnv {
  METADATA_USER_AGENT?: string;
  METADATA_CONTACT_EMAIL?: string;
}

/** Resolve the User-Agent string from optional environment overrides. */
export function resolveMetadataUserAgent(env?: MetadataUserAgentEnv): string {
  const explicit = env?.METADATA_USER_AGENT?.trim();
  if (explicit) return explicit;
  const email = env?.METADATA_CONTACT_EMAIL?.trim();
  return email ? `${DEFAULT_USER_AGENT} (+mailto:${email})` : DEFAULT_USER_AGENT;
}

/**
 * User-Agent applied by `fetchWithRetry`. Set once per aggregation from the
 * Worker env; the value is identical for every request in a deployment, so a
 * module-level variable is safe here and avoids threading `env` through every
 * provider.
 */
let activeUserAgent = DEFAULT_USER_AGENT;

/** Apply env-derived overrides before dispatching provider requests. */
export function configureMetadataUserAgent(env?: MetadataUserAgentEnv): void {
  activeUserAgent = resolveMetadataUserAgent(env);
}

export const PROVIDER_TIMEOUT_MS = 5_000;

/** Max number of tags kept per candidate (mirrors the backend tag validation). */
export const MAX_TAGS = 20;
/** Max characters per tag (mirrors the backend tag validation). */
export const MAX_TAG_LENGTH = 50;

/** Identity helper that preserves the concrete provider type. */
export const defineProvider = <P extends MetadataProvider>(p: P): P => p;

/* ------------------------------------------------------------------------- */
/* HTTP helpers                                                              */
/* ------------------------------------------------------------------------- */

export interface FetchOptions {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  /** Retry attempts for transient (5xx/network) failures; defaults to 2. */
  attempts?: number;
}

export async function fetchWithRetry(
  url: string,
  options: FetchOptions = {},
  attempts = options.attempts ?? 2,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: options.method ?? "GET",
        body: options.body,
        headers: {
          "User-Agent": activeUserAgent,
          Accept: "application/json",
          ...options.headers,
        },
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      });

      if (response.status >= 500 && attempt + 1 < attempts) {
        lastError = new Error(`http_${response.status}`);
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt + 1 >= attempts) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("network");
}

export async function getJson(
  url: string,
  options: FetchOptions = {},
): Promise<unknown> {
  const response = await fetchWithRetry(url, options);
  if (!response.ok) throw new Error(`http_${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error("parse");
  }
}

export async function getJsonBestEffort(
  url: string,
  options: FetchOptions = {},
): Promise<unknown | null> {
  try {
    return await getJson(url, options);
  } catch {
    return null;
  }
}

export function providerErrorCode(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return "timeout";
    }
    if (/^http_\d+$/.test(error.message)) return error.message;
    if (error.message === "parse") return "parse";
    if (error.message === "not_configured") return "not_configured";
    if (error.message === "provider_error") return "provider_error";
  }
  return "network";
}

/* ------------------------------------------------------------------------- */
/* Text helpers                                                              */
/* ------------------------------------------------------------------------- */

export function normalizeText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function textOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "value" in value) {
    const inner = (value as { value?: unknown }).value;
    if (typeof inner === "string") return inner;
  }
  return null;
}

/** Strip HTML tags + collapse whitespace from a provider abstract/description. */
export function stripHtml(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return text === "" ? null : text;
}

/**
 * Normalize provider tags/categories to the backend validation contract:
 * trim, drop blanks, cap each tag at 50 chars, de-duplicate (case-insensitive)
 * and keep at most 20 tags.
 */
export function sanitizeTags(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const tag = raw.replace(/\s+/g, " ").trim().slice(0, MAX_TAG_LENGTH).trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** Reconstruct an OpenAlex `abstract_inverted_index` into plain text. */
export function abstractFromInvertedIndex(index: unknown): string | null {
  if (!index || typeof index !== "object") return null;
  const words: Array<{ position: number; word: string }> = [];
  for (const [word, positions] of Object.entries(index as Record<string, unknown>)) {
    if (!Array.isArray(positions)) continue;
    for (const position of positions) {
      if (typeof position === "number" && Number.isFinite(position)) {
        words.push({ position, word });
      }
    }
  }
  if (words.length === 0) return null;
  words.sort((a, b) => a.position - b.position);
  return words.map((entry) => entry.word).join(" ").trim() || null;
}

export function clampScore(value: number): number {
  return Math.max(0, Math.min(1, Number(value.toFixed(3))));
}

/* ------------------------------------------------------------------------- */
/* Scoring, de-duplication and merging                                       */
/* ------------------------------------------------------------------------- */

export function scoreResult(
  result: NormalizedMetadataDto,
  query: MetadataQuery,
): number {
  let score = 0.35;

  if (query.isbn) {
    if (result.isbn && result.isbn.replace(/-/g, "") === query.isbn) score += 0.4;
    else if (result.isbn) score += 0.05;
  }

  const titleTarget = query.title ?? query.q ?? null;
  if (titleTarget) {
    const target = normalizeText(titleTarget);
    const candidate = normalizeText(result.title);
    if (target && candidate === target) score += 0.35;
    else if (target && candidate.includes(target)) score += 0.25;
    else if (target && target.includes(candidate) && candidate.length >= 3) {
      score += 0.15;
    }
  }

  if (query.author) {
    const target = normalizeText(query.author);
    if (result.authors.some((author) => normalizeText(author).includes(target))) {
      score += 0.15;
    }
  }

  if (result.description) score += 0.03;
  if (result.coverUrl) score += 0.02;

  return clampScore(score);
}

export function dedupeKey(result: NormalizedMetadataDto): string {
  if (result.isbn) return `isbn:${result.isbn.replace(/-/g, "")}`;
  const author = result.authors[0] ?? "";
  return `ta:${normalizeText(result.title)}|${normalizeText(author)}`;
}

export function scoreAll(
  results: NormalizedMetadataDto[],
  query: MetadataQuery,
): NormalizedMetadataDto[] {
  return results
    .map((result) => ({ ...result, score: scoreResult(result, query) }))
    .sort((a, b) => b.score - a.score);
}

export function dedupeScored(
  results: NormalizedMetadataDto[],
): NormalizedMetadataDto[] {
  const seen = new Map<string, NormalizedMetadataDto>();
  for (const result of results) {
    const key = dedupeKey(result);
    const existing = seen.get(key);
    if (!existing || result.score > existing.score) seen.set(key, result);
  }
  return [...seen.values()].sort((a, b) => b.score - a.score);
}

function providerRank(priority: readonly string[], id: string): number {
  const index = priority.indexOf(id);
  return index === -1 ? priority.length : index;
}

/** Order results by the caller's provider priority, falling back to score. */
export function prioritize(
  results: readonly NormalizedMetadataDto[],
  priority: readonly string[] = [],
): NormalizedMetadataDto[] {
  return [...results].sort(
    (a, b) =>
      providerRank(priority, a.provider) - providerRank(priority, b.provider) ||
      b.score - a.score,
  );
}

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** Return the first non-empty value from the ordered provider list. */
function pickFirst<T>(
  ordered: readonly NormalizedMetadataDto[],
  get: (result: NormalizedMetadataDto) => T | null,
): T | null {
  for (const result of ordered) {
    const value = get(result);
    if (hasValue(value)) return value;
  }
  return null;
}

/**
 * Merge normalized results into a single record. Fields prefer the highest
 * priority provider first, with score as the tie-breaker.
 */
export function mergeNormalized(
  results: NormalizedMetadataDto[],
  priority: readonly string[] = [],
): NormalizedMetadataDto | null {
  if (results.length === 0) return null;

  const ordered = prioritize(results, priority);
  const base = ordered[0]!;

  return {
    provider: "merged",
    providerId: pickFirst(ordered, (entry) => entry.providerId),
    title: base.title,
    subtitle: pickFirst(ordered, (entry) => entry.subtitle),
    authors:
      pickFirst(ordered, (entry) => (entry.authors.length ? entry.authors : null)) ?? [],
    isbn: pickFirst(ordered, (entry) => entry.isbn),
    publisher: pickFirst(ordered, (entry) => entry.publisher),
    publishedDate: pickFirst(ordered, (entry) => entry.publishedDate),
    description: pickFirst(ordered, (entry) => entry.description),
    language: pickFirst(ordered, (entry) => entry.language),
    pageCount: pickFirst(ordered, (entry) => entry.pageCount),
    series: pickFirst(ordered, (entry) => entry.series),
    seriesIndex: pickFirst(ordered, (entry) => entry.seriesIndex),
    categories: uniqueStrings(ordered.flatMap((entry) => entry.categories)),
    coverUrl: pickFirst(ordered, (entry) => entry.coverUrl),
    score: Math.max(...results.map((entry) => entry.score)),
  };
}

/* ------------------------------------------------------------------------- */
/* Execution                                                                 */
/* ------------------------------------------------------------------------- */

/** Run a single provider, capturing failures as a status instead of throwing. */
export async function runProvider(
  provider: ProviderId,
  run: () => Promise<NormalizedMetadataDto[]>,
): Promise<ProviderResponse> {
  try {
    const results = await run();
    return { provider, ok: true, results, error: null };
  } catch (error) {
    return {
      provider,
      ok: false,
      results: [],
      error: providerErrorCode(error),
    };
  }
}
