/**
 * Open Library provider.
 *
 * Supports a fast ISBN edition lookup (walking into the work + authors) and the
 * general search endpoint for free-text / title+author queries.
 */

import type { Env, NormalizedMetadataDto } from "../../../types";
import { uniqueStrings } from "../../validation";
import { defineProvider, getJson, getJsonBestEffort, textOf } from "../shared";
import type { MetadataQuery } from "../types";

interface OpenLibraryEdition {
  key?: string;
  title?: string;
  subtitle?: string;
  publishers?: string[];
  publish_date?: string;
  number_of_pages?: number;
  isbn_13?: string[];
  isbn_10?: string[];
  languages?: Array<{ key?: string }>;
  covers?: number[];
  works?: Array<{ key?: string }>;
  authors?: Array<{ key?: string }>;
  by_statement?: string;
  series?: string[] | string;
  description?: string | { value?: string };
  subjects?: string[];
}

interface OpenLibraryWork {
  title?: string;
  description?: string | { value?: string };
  authors?: Array<{ author?: { key?: string }; key?: string }>;
  first_publish_date?: string;
  subjects?: string[];
}

interface OpenLibraryAuthor {
  name?: string;
}

interface OpenLibraryDoc {
  key?: string;
  title?: string;
  subtitle?: string;
  author_name?: string[];
  first_publish_year?: number;
  publisher?: string[];
  isbn?: string[];
  cover_i?: number;
  number_of_pages_median?: number;
  language?: string[];
  subject?: string[];
  series?: string[];
}

interface OpenLibrarySearchResponse {
  docs?: OpenLibraryDoc[];
}

function openLibraryAuthorKey(entry: {
  author?: { key?: string };
  key?: string;
}): string | null {
  return entry.author?.key ?? entry.key ?? null;
}

/** Wrapper preserved for direct callers. */
export async function queryOpenLibraryIsbn(
  _env: Env,
  isbn: string,
): Promise<NormalizedMetadataDto[]> {
  let edition: OpenLibraryEdition;
  try {
    edition = (await getJson(
      `https://openlibrary.org/isbn/${encodeURIComponent(isbn)}.json`,
    )) as OpenLibraryEdition;
  } catch (error) {
    // A missing edition is a successful, empty lookup rather than an outage.
    if (error instanceof Error && error.message === "http_404") return [];
    throw error;
  }
  if (!edition?.title) return [];

  const workKey = edition.works?.[0]?.key;
  const work = workKey
    ? ((await getJsonBestEffort(
        `https://openlibrary.org${workKey}.json`,
      )) as OpenLibraryWork | null)
    : null;

  const authorKeys = new Set<string>();
  for (const entry of edition.authors ?? []) {
    if (entry.key) authorKeys.add(entry.key);
  }
  for (const entry of work?.authors ?? []) {
    const key = openLibraryAuthorKey(entry);
    if (key) authorKeys.add(key);
  }

  const authorNames = (
    await Promise.all(
      [...authorKeys].slice(0, 3).map(async (key) => {
        const author = (await getJsonBestEffort(
          `https://openlibrary.org${key}.json`,
        )) as OpenLibraryAuthor | null;
        return author?.name ?? null;
      }),
    )
  ).filter((name): name is string => Boolean(name));

  const coverId = edition.covers?.[0];
  const coverUrl =
    typeof coverId === "number" && coverId > 0
      ? `https://covers.openlibrary.org/b/id/${coverId}-L.jpg`
      : `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg`;

  const rawSeries = edition.series;
  const series = Array.isArray(rawSeries)
    ? (rawSeries[0] ?? null)
    : (rawSeries ?? null);

  return [
    {
      provider: "open_library",
      providerId: edition.key ?? null,
      title: edition.title ?? work?.title ?? "",
      subtitle: edition.subtitle ?? null,
      authors: authorNames,
      isbn: edition.isbn_13?.[0] ?? isbn ?? edition.isbn_10?.[0] ?? null,
      publisher: edition.publishers?.[0] ?? null,
      publishedDate: edition.publish_date ?? work?.first_publish_date ?? null,
      description: textOf(work?.description) ?? textOf(edition.description) ?? null,
      language: edition.languages?.[0]?.key?.split("/").pop() ?? null,
      pageCount:
        typeof edition.number_of_pages === "number"
          ? edition.number_of_pages
          : null,
      series,
      seriesIndex: null,
      categories: uniqueStrings([
        ...(work?.subjects ?? []),
        ...(edition.subjects ?? []),
      ]).slice(0, 10),
      coverUrl,
      score: 0,
    },
  ];
}

function buildOpenLibrarySearch(query: MetadataQuery): string {
  if (query.q) return query.q;
  if (query.title && query.author) return `${query.title} ${query.author}`;
  return query.title ?? "";
}

function normalizeOpenLibraryDoc(
  doc: OpenLibraryDoc,
): NormalizedMetadataDto | null {
  if (!doc.title) return null;

  const isbnList = doc.isbn ?? [];
  const isbn =
    isbnList.find((value) => /^\d{13}$/.test(value)) ?? isbnList[0] ?? null;
  const coverUrl =
    typeof doc.cover_i === "number"
      ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`
      : null;

  return {
    provider: "open_library",
    providerId: doc.key ?? null,
    title: doc.title,
    subtitle: doc.subtitle ?? null,
    authors: doc.author_name ?? [],
    isbn,
    publisher: doc.publisher?.[0] ?? null,
    publishedDate:
      typeof doc.first_publish_year === "number"
        ? String(doc.first_publish_year)
        : null,
    description: null,
    language: doc.language?.[0] ?? null,
    pageCount:
      typeof doc.number_of_pages_median === "number"
        ? doc.number_of_pages_median
        : null,
    series: doc.series?.[0] ?? null,
    seriesIndex: null,
    categories: uniqueStrings(doc.subject ?? []).slice(0, 10),
    coverUrl,
    score: 0,
  };
}

/** Wrapper preserved for direct callers. */
export async function queryOpenLibrarySearch(
  _env: Env,
  query: MetadataQuery,
): Promise<NormalizedMetadataDto[]> {
  const term = buildOpenLibrarySearch(query);
  if (!term) return [];

  const url = new URL("https://openlibrary.org/search.json");
  url.searchParams.set("q", term);
  url.searchParams.set("limit", String(Math.min(Math.max(query.limit, 1), 20)));

  const data = (await getJson(url.toString())) as OpenLibrarySearchResponse;
  if (!Array.isArray(data.docs)) return [];
  return data.docs
    .map(normalizeOpenLibraryDoc)
    .filter((entry): entry is NormalizedMetadataDto => entry !== null);
}

export const openLibraryProvider = defineProvider({
  id: "open_library",
  label: "Open Library",
  enabled: () => true,
  search: (env, query) => queryOpenLibrarySearch(env, query),
  lookupByIsbn: (env, isbn) => queryOpenLibraryIsbn(env, isbn),
  allowedCoverHosts: ["covers.openlibrary.org", "*.archive.org"],
});
