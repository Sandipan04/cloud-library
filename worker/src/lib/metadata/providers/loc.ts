/**
 * Library of Congress provider.
 *
 * Queries the LOC JSON search endpoint for book records. No key is required.
 * LOC payloads are loosely typed (scalars or arrays), so every field is
 * normalized defensively.
 */

import type { Env, NormalizedMetadataDto } from "../../../types";
import { defineProvider, getJson, sanitizeTags, stripHtml } from "../shared";
import type { MetadataQuery } from "../types";

interface LocItem {
  isbn?: string | string[];
  created_published?: string | string[];
  contributor?: string | string[];
}

interface LocResult {
  id?: string;
  url?: string;
  title?: string;
  contributor?: string | string[];
  date?: string;
  description?: string | string[];
  image_url?: string | string[];
  subject?: string | string[];
  language?: string | string[];
  item?: LocItem;
}

interface LocResponse {
  results?: LocResult[];
}

/** Coerce a scalar-or-array field into a trimmed string array. */
function toArray(value: string | string[] | undefined): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === "string");
  return [];
}

function locTerm(query: MetadataQuery): string {
  if (query.isbn) return query.isbn;
  if (query.q) return query.q;
  if (query.title && query.author) return `${query.title} ${query.author}`;
  return query.title ?? "";
}

function normalizeLoc(entry: LocResult): NormalizedMetadataDto | null {
  const title = entry.title?.replace(/\s+/g, " ").trim();
  if (!title) return null;

  const isbnList = toArray(entry.item?.isbn).map((value) => value.trim()).filter(Boolean);
  const isbn =
    isbnList.find((value) => /^\d{13}$/.test(value.replace(/-/g, ""))) ?? isbnList[0] ?? null;

  // LOC returns the largest image last; prefer it for a crisp cover.
  const images = toArray(entry.image_url).filter(Boolean);
  const coverUrl = images.length ? images[images.length - 1]! : null;

  const publishers = toArray(entry.item?.created_published)
    .concat(toArray(entry.item?.contributor))
    .concat(toArray(entry.contributor));
  const publisher = publishers[0]?.replace(/\s+/g, " ").trim() ?? null;

  return {
    provider: "loc",
    providerId: entry.id ?? entry.url ?? null,
    title,
    subtitle: null,
    authors: toArray(entry.contributor)
      .map((value) => value.replace(/\s+/g, " ").trim())
      .filter(Boolean),
    isbn,
    publisher,
    publishedDate: entry.date?.trim() ?? null,
    description: stripHtml(toArray(entry.description)[0] ?? null),
    language: toArray(entry.language)[0]?.trim() ?? null,
    pageCount: null,
    series: null,
    seriesIndex: null,
    categories: sanitizeTags(toArray(entry.subject)),
    coverUrl,
    score: 0,
  };
}

/** Wrapper preserved for direct callers. */
export async function queryLoc(
  _env: Env,
  query: MetadataQuery,
): Promise<NormalizedMetadataDto[]> {
  const term = locTerm(query);
  if (!term) return [];

  const url = new URL("https://www.loc.gov/books/");
  url.searchParams.set("q", term);
  url.searchParams.set("fo", "json");
  url.searchParams.set("c", "5");

  const data = (await getJson(url.toString(), { attempts: 1 })) as LocResponse;
  if (!Array.isArray(data.results)) return [];
  return data.results
    .slice(0, 5)
    .map(normalizeLoc)
    .filter((entry): entry is NormalizedMetadataDto => entry !== null);
}

export const locProvider = defineProvider({
  id: "loc",
  label: "Library of Congress",
  enabled: () => true,
  search: (env, query) => queryLoc(env, query),
  lookupByIsbn: (env, isbn) => queryLoc(env, { isbn, limit: 5 }),
  allowedCoverHosts: ["*.loc.gov"],
});
