/**
 * Gutendex provider (Project Gutenberg catalogue mirror).
 *
 * Free, no key. Supplies public-domain texts with limited metadata (no
 * publisher or publication date) but reliable cover images.
 */

import type { Env, NormalizedMetadataDto } from "../../../types";
import { defineProvider, getJson, sanitizeTags } from "../shared";
import type { MetadataQuery } from "../types";

interface GutendexAuthor {
  name?: string;
}

interface GutendexBook {
  id?: number;
  title?: string;
  authors?: GutendexAuthor[];
  subjects?: string[];
  bookshelves?: string[];
  languages?: string[];
  formats?: Record<string, string>;
}

interface GutendexResponse {
  results?: GutendexBook[];
}

function gutendexTerm(query: MetadataQuery): string {
  if (query.isbn) return query.isbn;
  if (query.q) return query.q;
  if (query.title && query.author) return `${query.title} ${query.author}`;
  return query.title ?? "";
}

/** Flip a Gutenberg "Last, First" author name into "First Last". */
function flipAuthorName(raw: string): string {
  const name = raw.replace(/\s+/g, " ").trim();
  const comma = name.indexOf(",");
  if (comma === -1) return name;
  const last = name.slice(0, comma).trim();
  const first = name.slice(comma + 1).trim();
  if (!first) return last;
  if (!last) return first;
  // Names with additional commas (e.g. "Last, First, Jr.") keep the suffix.
  return `${first} ${last}`;
}

/** Drop the "Browsing: " catalogue prefix and trim. */
function cleanShelf(value: string): string {
  return value.replace(/^browsing:\s*/i, "").trim();
}

function normalizeGutendex(book: GutendexBook): NormalizedMetadataDto | null {
  const title = book.title?.replace(/\s+/g, " ").trim();
  if (!title) return null;

  const authors = (book.authors ?? [])
    .map((entry) => (entry.name ? flipAuthorName(entry.name) : ""))
    .filter(Boolean);

  const tags = sanitizeTags([
    ...(book.subjects ?? []),
    ...(book.bookshelves ?? []).map(cleanShelf),
  ]);

  return {
    provider: "gutendex",
    providerId: typeof book.id === "number" ? String(book.id) : null,
    title,
    subtitle: null,
    authors,
    isbn: null,
    publisher: null,
    publishedDate: null,
    description: null,
    language: book.languages?.[0] ?? null,
    pageCount: null,
    series: null,
    seriesIndex: null,
    categories: tags,
    coverUrl: book.formats?.["image/jpeg"] ?? null,
    score: 0,
  };
}

/** Wrapper preserved for direct callers. */
export async function queryGutendex(
  _env: Env,
  query: MetadataQuery,
): Promise<NormalizedMetadataDto[]> {
  const term = gutendexTerm(query);
  if (!term) return [];

  const url = new URL("https://gutendex.com/books");
  url.searchParams.set("search", term);

  const data = (await getJson(url.toString(), { attempts: 1 })) as GutendexResponse;
  if (!Array.isArray(data.results)) return [];
  return data.results
    .slice(0, 5)
    .map(normalizeGutendex)
    .filter((entry): entry is NormalizedMetadataDto => entry !== null);
}

export const gutendexProvider = defineProvider({
  id: "gutendex",
  label: "Gutendex",
  enabled: () => true,
  search: (env, query) => queryGutendex(env, query),
  lookupByIsbn: (env, isbn) => queryGutendex(env, { isbn, limit: 5 }),
  allowedCoverHosts: ["www.gutenberg.org", "*.gutenberg.org"],
});
