/**
 * Crossref provider.
 *
 * Uses the public `works` endpoint filtered to book-like records. No key is
 * required. Crossref rarely supplies cover art, so `coverUrl` is usually null;
 * the UI is expected to keep the book's existing cover in that case.
 */

import type { Env, NormalizedMetadataDto } from "../../../types";
import {
  defineProvider,
  getJson,
  sanitizeTags,
  stripHtml,
} from "../shared";
import type { MetadataQuery } from "../types";

interface CrossrefAuthor {
  given?: string;
  family?: string;
  name?: string;
}

interface CrossrefDateParts {
  "date-parts"?: number[][];
}

interface CrossrefItem {
  DOI?: string;
  title?: string[];
  subtitle?: string[];
  author?: CrossrefAuthor[];
  publisher?: string;
  issued?: CrossrefDateParts;
  abstract?: string;
  ISBN?: string[];
  language?: string;
  "number-of-pages"?: string;
  "page-count"?: number;
  subject?: string[];
}

interface CrossrefResponse {
  message?: { items?: CrossrefItem[] };
}

/** Build the free-text term used for a bibliographic query. */
function crossrefTerm(query: MetadataQuery): string {
  if (query.isbn) return query.isbn;
  if (query.q) return query.q;
  if (query.title && query.author) return `${query.title} ${query.author}`;
  return query.title ?? "";
}

function crossrefDate(parts?: CrossrefDateParts): string | null {
  const values = parts?.["date-parts"]?.[0];
  if (!Array.isArray(values) || values.length === 0) return null;
  const [year, month, day] = values;
  if (typeof year !== "number") return null;
  const pad = (value: number) => String(value).padStart(2, "0");
  if (typeof month === "number" && typeof day === "number") {
    return `${year}-${pad(month)}-${pad(day)}`;
  }
  if (typeof month === "number") return `${year}-${pad(month)}`;
  return String(year);
}

function crossrefPageCount(item: CrossrefItem): number | null {
  if (typeof item["page-count"] === "number") return item["page-count"];
  const raw = item["number-of-pages"];
  if (typeof raw === "string") {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function normalizeCrossref(item: CrossrefItem): NormalizedMetadataDto | null {
  const title = item.title?.[0]?.trim();
  if (!title) return null;

  const authors = (item.author ?? [])
    .map((entry) => {
      if (entry.name) return entry.name.trim();
      const parts = [entry.given, entry.family].filter(
        (part): part is string => typeof part === "string" && part.trim() !== "",
      );
      return parts.join(" ").trim();
    })
    .filter(Boolean);

  return {
    provider: "crossref",
    providerId: item.DOI ?? null,
    title,
    subtitle: item.subtitle?.[0]?.trim() ?? null,
    authors,
    isbn: item.ISBN?.[0] ?? null,
    publisher: item.publisher?.trim() ?? null,
    publishedDate: crossrefDate(item.issued),
    description: stripHtml(item.abstract),
    language: item.language?.trim() ?? null,
    pageCount: crossrefPageCount(item),
    series: null,
    seriesIndex: null,
    categories: sanitizeTags(item.subject ?? []),
    coverUrl: null,
    score: 0,
  };
}

/** Wrapper preserved for direct callers. */
export async function queryCrossref(
  _env: Env,
  query: MetadataQuery,
): Promise<NormalizedMetadataDto[]> {
  const term = crossrefTerm(query);
  if (!term) return [];

  const url = new URL("https://api.crossref.org/works");
  url.searchParams.set("query.bibliographic", term);
  url.searchParams.set("filter", "type:monograph,type:book,type:edited-book");
  url.searchParams.set("rows", "5");

  const data = (await getJson(url.toString(), { attempts: 1 })) as CrossrefResponse;
  const items = data.message?.items;
  if (!Array.isArray(items)) return [];
  return items
    .map(normalizeCrossref)
    .filter((entry): entry is NormalizedMetadataDto => entry !== null);
}

export const crossrefProvider = defineProvider({
  id: "crossref",
  label: "Crossref",
  enabled: () => true,
  search: (env, query) => queryCrossref(env, query),
  lookupByIsbn: (env, isbn) => queryCrossref(env, { isbn, limit: 5 }),
  allowedCoverHosts: [],
});
