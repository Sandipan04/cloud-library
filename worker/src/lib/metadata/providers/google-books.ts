/**
 * Google Books provider.
 *
 * Uses the public v1 volumes endpoint; an API key (when present) only raises
 * the anonymous quota. Search covers ISBN, title+author and free-text queries.
 */

import type { Env, NormalizedMetadataDto } from "../../../types";
import { defineProvider, getJson } from "../shared";
import type { MetadataQuery } from "../types";

interface GoogleIdentifier {
  type?: string;
  identifier?: string;
}

interface GoogleVolumeInfo {
  title?: string;
  subtitle?: string;
  authors?: string[];
  publisher?: string;
  publishedDate?: string;
  description?: string;
  industryIdentifiers?: GoogleIdentifier[];
  pageCount?: number;
  categories?: string[];
  language?: string;
  imageLinks?: { thumbnail?: string; smallThumbnail?: string };
}

interface GoogleVolume {
  id?: string;
  volumeInfo?: GoogleVolumeInfo;
}

function buildGoogleQuery(query: MetadataQuery): string {
  if (query.isbn) return `isbn:${query.isbn}`;
  if (query.title && query.author) {
    return `intitle:${query.title} inauthor:${query.author}`;
  }
  if (query.title) return `intitle:${query.title}`;
  return query.q ?? "";
}

/**
 * Force a high-resolution (`zoom=5`) Google Books cover. The default search
 * payload often returns `zoom=1` thumbnails (~128px) which look pixelated once
 * rendered in a retina book grid.
 */
function highResCover(url: string): string {
  let out = url.replace(/^http:/i, "https:");
  if (/[?&]zoom=\d+/.test(out)) {
    out = out.replace(/([?&])zoom=\d+/, "$1zoom=1");
  } else {
    out += `${out.includes("?") ? "&" : "?"}zoom=1`;
  }
  return out;
}

function normalizeGoogle(volume: GoogleVolume): NormalizedMetadataDto | null {
  const info = volume.volumeInfo;
  if (!info?.title) return null;

  const identifiers = info.industryIdentifiers ?? [];
  const isbn13 = identifiers.find((entry) => entry.type === "ISBN_13")?.identifier;
  const isbn10 = identifiers.find((entry) => entry.type === "ISBN_10")?.identifier;
  const cover =
    info.imageLinks?.thumbnail ?? info.imageLinks?.smallThumbnail ?? null;

  return {
    provider: "google_books",
    providerId: volume.id ?? null,
    title: info.title,
    subtitle: info.subtitle ?? null,
    authors: info.authors ?? [],
    isbn: isbn13 ?? isbn10 ?? null,
    publisher: info.publisher ?? null,
    publishedDate: info.publishedDate ?? null,
    description: info.description ?? null,
    language: info.language ?? null,
    pageCount: typeof info.pageCount === "number" ? info.pageCount : null,
    series: null,
    seriesIndex: null,
    categories: info.categories ?? [],
    coverUrl: cover ? highResCover(cover) : null,
    score: 0,
  };
}

/** Wrapper preserved for direct callers. */
export async function queryGoogleBooks(
  env: Env,
  query: MetadataQuery,
): Promise<NormalizedMetadataDto[]> {
  const term = buildGoogleQuery(query);
  if (!term) return [];

  const url = new URL("https://www.googleapis.com/books/v1/volumes");
  url.searchParams.set("q", term);
  url.searchParams.set("maxResults", String(Math.min(Math.max(query.limit, 1), 20)));
  url.searchParams.set("printType", "books");

  const key = env.GOOGLE_BOOKS_API_KEY?.trim();
  if (key) url.searchParams.set("key", key);

  const data = (await getJson(url.toString())) as { items?: GoogleVolume[] };
  if (!Array.isArray(data.items)) return [];
  return data.items
    .map(normalizeGoogle)
    .filter((entry): entry is NormalizedMetadataDto => entry !== null);
}

export const googleBooksProvider = defineProvider({
  id: "google_books",
  label: "Google Books",
  enabled: () => true,
  search: (env, query) => queryGoogleBooks(env, query),
  lookupByIsbn: (env, isbn) => queryGoogleBooks(env, { isbn, limit: 5 }),
  allowedCoverHosts: ["books.google.com", "*.googleusercontent.com"],
});
