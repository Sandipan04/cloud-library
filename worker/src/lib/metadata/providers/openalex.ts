/**
 * OpenAlex provider.
 *
 * Searches book/monograph works. No key is required; `OPENALEX_API_KEY` (when
 * present) opts into the polite pool for higher rate limits.
 */

import type { Env, NormalizedMetadataDto } from "../../../types";
import {
  abstractFromInvertedIndex,
  defineProvider,
  getJson,
  sanitizeTags,
} from "../shared";
import type { MetadataQuery } from "../types";

interface OpenAlexAuthor {
  author?: { display_name?: string };
}

interface OpenAlexTopic {
  display_name?: string;
}

interface OpenAlexBiblio {
  first_page?: string | number;
  last_page?: string | number;
}

interface OpenAlexWork {
  id?: string;
  display_name?: string;
  title?: string;
  authorships?: OpenAlexAuthor[];
  publication_year?: number;
  publication_date?: string;
  primary_location?: { source?: { display_name?: string } | null };
  abstract_inverted_index?: Record<string, number[]>;
  ids?: { isbn?: string | string[] };
  language?: string;
  biblio?: OpenAlexBiblio;
  topics?: OpenAlexTopic[];
  concepts?: OpenAlexTopic[];
}

interface OpenAlexResponse {
  results?: OpenAlexWork[];
}

function openAlexTerm(query: MetadataQuery): string {
  if (query.isbn) return query.isbn;
  if (query.q) return query.q;
  if (query.title && query.author) return `${query.title} ${query.author}`;
  return query.title ?? "";
}

/** Short W-id from a full OpenAlex URL (e.g. https://openalex.org/W123 → W123). */
function openAlexId(value?: string): string | null {
  if (!value) return null;
  const trimmed = value.replace(/\/+$/, "");
  const id = trimmed.split("/").pop();
  return id || trimmed;
}

function openAlexIsbn(ids?: { isbn?: string | string[] }): string | null {
  const raw = ids?.isbn;
  if (typeof raw === "string") return raw.trim() || null;
  if (Array.isArray(raw)) {
    const values = raw.map((value) => String(value).trim()).filter(Boolean);
    return values.find((value) => /^\d{13}$/.test(value.replace(/-/g, ""))) ?? values[0] ?? null;
  }
  return null;
}

function openAlexPageCount(biblio?: OpenAlexBiblio): number | null {
  const first = Number.parseInt(String(biblio?.first_page ?? ""), 10);
  const last = Number.parseInt(String(biblio?.last_page ?? ""), 10);
  if (Number.isFinite(first) && Number.isFinite(last) && last >= first) {
    return last - first + 1;
  }
  return null;
}

function normalizeOpenAlex(work: OpenAlexWork): NormalizedMetadataDto | null {
  const title = (work.display_name ?? work.title ?? "").trim();
  if (!title) return null;

  const authors = (work.authorships ?? [])
    .map((entry) => entry.author?.display_name?.trim() ?? "")
    .filter(Boolean);

  const topics = [...(work.topics ?? []), ...(work.concepts ?? [])]
    .map((entry) => entry.display_name ?? "")
    .filter(Boolean);

  return {
    provider: "openalex",
    providerId: openAlexId(work.id),
    title,
    subtitle: null,
    authors,
    isbn: openAlexIsbn(work.ids),
    publisher: work.primary_location?.source?.display_name?.trim() ?? null,
    publishedDate:
      work.publication_date ??
      (typeof work.publication_year === "number" ? String(work.publication_year) : null),
    description: abstractFromInvertedIndex(work.abstract_inverted_index),
    language: work.language?.trim() ?? null,
    pageCount: openAlexPageCount(work.biblio),
    series: null,
    seriesIndex: null,
    categories: sanitizeTags(topics),
    coverUrl: null,
    score: 0,
  };
}

/** Wrapper preserved for direct callers. */
export async function queryOpenAlex(
  env: Env,
  query: MetadataQuery,
): Promise<NormalizedMetadataDto[]> {
  const term = openAlexTerm(query);
  if (!term) return [];

  const url = new URL("https://api.openalex.org/works");
  url.searchParams.set("search", term);
  url.searchParams.set("filter", "type:book|monograph");
  url.searchParams.set("per_page", "5");

  const key = env.OPENALEX_API_KEY?.trim();
  if (key) url.searchParams.set("api_key", key);

  const data = (await getJson(url.toString(), { attempts: 1 })) as OpenAlexResponse;
  if (!Array.isArray(data.results)) return [];
  return data.results
    .map(normalizeOpenAlex)
    .filter((entry): entry is NormalizedMetadataDto => entry !== null);
}

export const openAlexProvider = defineProvider({
  id: "openalex",
  label: "OpenAlex",
  enabled: () => true,
  search: (env, query) => queryOpenAlex(env, query),
  lookupByIsbn: (env, isbn) => queryOpenAlex(env, { isbn, limit: 5 }),
  allowedCoverHosts: [],
});
