/**
 * Hardcover provider (GraphQL).
 *
 * Requires `HARDCOVER_API_TOKEN`; when it is missing the lookup reports a
 * `not_configured` status instead of failing the whole aggregation.
 */

import type { Env, NormalizedMetadataDto } from "../../../types";
import { defineProvider, getJson, normalizeText } from "../shared";
import type { MetadataQuery } from "../types";

interface HardcoverBook {
  id?: number | string;
  title?: string;
  subtitle?: string | null;
  description?: string | null;
  pages?: number | null;
  release_date?: string | null;
  isbn_13?: string | null;
  isbn_10?: string | null;
  image?: { url?: string | null } | null;
  contributions?: Array<{ author?: { name?: string | null } | null }>;
  book_series?: Array<{
    position?: number | string | null;
    series?: { name?: string | null } | null;
  }>;
}

const HARDCOVER_FIELDS = `
  id
  title
  subtitle
  description
  pages
  release_date
  isbn_13
  isbn_10
  image { url }
  contributions { author { name } }
  book_series { position series { name } }
`;

function normalizeHardcover(book: HardcoverBook): NormalizedMetadataDto | null {
  if (!book.title) return null;

  const seriesEntry = book.book_series?.[0];
  const rawPosition = seriesEntry?.position;
  let seriesIndex: number | null = null;
  if (typeof rawPosition === "number") {
    seriesIndex = rawPosition;
  } else if (typeof rawPosition === "string" && rawPosition.trim()) {
    const parsed = Number.parseFloat(rawPosition);
    if (Number.isFinite(parsed)) seriesIndex = parsed;
  }

  const authors = (book.contributions ?? [])
    .map((entry) => entry.author?.name ?? null)
    .filter((name): name is string => Boolean(name));

  return {
    provider: "hardcover",
    providerId: book.id !== undefined ? String(book.id) : null,
    title: book.title,
    subtitle: book.subtitle ?? null,
    authors,
    isbn: book.isbn_13 ?? book.isbn_10 ?? null,
    publisher: null,
    publishedDate: book.release_date ?? null,
    description: book.description ?? null,
    language: null,
    pageCount: typeof book.pages === "number" ? book.pages : null,
    series: seriesEntry?.series?.name ?? null,
    seriesIndex,
    categories: [],
    coverUrl: book.image?.url ?? null,
    score: 0,
  };
}

/** Wrapper preserved for direct callers. */
export async function queryHardcover(
  env: Env,
  query: MetadataQuery,
): Promise<NormalizedMetadataDto[]> {
  const token = env.HARDCOVER_API_TOKEN?.trim();
  if (!token) throw new Error("not_configured");

  let graphql: string;
  let variables: Record<string, unknown>;

  if (query.isbn) {
    graphql = `query ($isbn: String!) {
      books(where: { isbn_13: { _eq: $isbn } }, limit: 5) { ${HARDCOVER_FIELDS} }
    }`;
    variables = { isbn: query.isbn };
  } else {
    const term = query.title ?? query.q ?? "";
    if (!term) return [];
    graphql = `query ($term: String!, $limit: Int!) {
      books(where: { title: { _ilike: $term } }, limit: $limit) { ${HARDCOVER_FIELDS} }
    }`;
    variables = {
      term: `%${term}%`,
      limit: Math.min(Math.max(query.limit, 1), 20),
    };
  }

  const data = (await getJson("https://api.hardcover.app/v1/graphql", {
    method: "POST",
    body: JSON.stringify({ query: graphql, variables }),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
  })) as {
    data?: { books?: HardcoverBook[] };
    errors?: unknown;
  };

  const books = data.data?.books;
  if (!Array.isArray(books)) {
    if (data.errors) throw new Error("provider_error");
    return [];
  }

  let results = books
    .map(normalizeHardcover)
    .filter((entry): entry is NormalizedMetadataDto => entry !== null);

  if (query.author) {
    const target = normalizeText(query.author);
    results = results.filter((entry) =>
      entry.authors.some((author) => normalizeText(author).includes(target)),
    );
  }
  return results;
}

export const hardcoverProvider = defineProvider({
  id: "hardcover",
  label: "Hardcover",
  enabled: () => true,
  search: (env, query) => queryHardcover(env, query),
  lookupByIsbn: (env, isbn) => queryHardcover(env, { isbn, limit: 5 }),
  allowedCoverHosts: ["assets.hardcover.app", "*.hardcover.app"],
});
