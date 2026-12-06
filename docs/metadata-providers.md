# Metadata Providers

Cloud Library fetches book metadata from **seven** independent providers. A single search fans out to all of them in parallel and merges the results, so you get the best available title, author, cover, description, and more with one query. This guide documents the provider set, how aggregation works, and how to add a new provider.

> Source of truth: `worker/src/lib/metadata/` (registry in `registry.ts`, shared plumbing in `shared.ts`, one file per provider in `providers/`).

## The seven providers

| Provider | ID | Auth requirements | Cover hosts allowed | Best for |
|---|---|---|---|---|
| **Google Books** | `google_books` | Always on. Optional `GOOGLE_BOOKS_API_KEY` raises quota. | `books.google.com`, `*.googleusercontent.com` | Broadest general catalog; strong covers and descriptions. |
| **Open Library** | `open_library` | None. | `covers.openlibrary.org`, `*.archive.org` | Public-domain and library catalog data; work + author records. |
| **Hardcover** | `hardcover` | **Requires `HARDCOVER_API_TOKEN`**, else reports `not_configured` and is skipped. | `assets.hardcover.app`, `*.hardcover.app` | Modern fiction, series & reading-order data (GraphQL at `api.hardcover.app/v1/graphql`). |
| **Crossref** | `crossref` | None. | — | Academic & scholarly monographs, edited books (DOI-keyed). |
| **OpenAlex** | `openalex` | Optional `OPENALEX_API_KEY` joins the polite pool. | — | Scholarly works; reconstructs abstracts from the inverted index. |
| **Gutendex** | `gutendex` | None. | `www.gutenberg.org`, `*.gutenberg.org` | Project Gutenberg public-domain titles; converts "Last, First" names. |
| **Library of Congress** | `loc` | None. | `*.loc.gov` | Authoritative cataloging records, subject headings, LCSH data. |

**Rate limits (general public knowledge, not enforced by the app).** Cloud Library applies its own per-request timeout and retry policy (below) rather than tracking provider quotas. For rough planning, Google Books is quota-based per key, Open Library is generous but asks for reasonable use, Crossref and OpenAlex both offer "polite pool" tiers when you identify yourself or supply a key, and Gutendex/LOC are lightweight public endpoints. Supplying the optional keys is always the safest way to avoid throttling.

## How parallel aggregation works

A metadata lookup (free-text search or ISBN) is handled by `aggregateMetadataByIds` in `worker/src/lib/metadata/index.ts`:

1. **Fan-out.** Every requested provider that is registered and enabled is queried **in parallel** via `Promise.allSettled`. Disabled or unknown ids are skipped.
2. **Never-all-fail.** Each provider runs inside `runProvider`, which **catches every error** and converts it into a status object (`{ provider, ok, results, error }`) instead of throwing. A single dead provider can never fail the whole lookup. (Even so, `aggregateMetadataByIds` keeps a defensive `Promise.allSettled` fallback.)
3. **Timeouts.** Every HTTP call uses `AbortSignal.timeout(5000)` — `PROVIDER_TIMEOUT_MS = 5000` in `shared.ts`. Timed-out calls are reported as `error: "timeout"`.
4. **Retries.** `fetchWithRetry` retries transient failures (5xx / network) with a default of **2 attempts**, automatically including a `User-Agent: CloudLibrary/1.0 (mailto:admin@cloud-library.pages.dev)`. Providers whose upstreams dislike retries (Crossref, OpenAlex, Gutendex, LOC) pass `attempts: 1`.
5. **Normalization.** Each provider maps its raw payload into the shared `NormalizedMetadataDto` shape (`title`, `subtitle`, `authors`, `isbn`, `publisher`, `publishedDate`, `language`, `pageCount`, `series`, `seriesIndex`, `description`, `categories`, `coverUrl`, `score`). Helpers like `stripHtml`, `abstractFromInvertedIndex`, and `sanitizeTags` keep the output consistent.
6. **Tag sanitization.** `sanitizeTags` trims, collapses whitespace, caps each tag at **50 chars**, de-duplicates case-insensitively, and keeps at most **20 tags** — matching the backend tag rules.
7. **Scoring.** `scoreResult` gives each result a 0–1 score based on ISBN exact-match, title match (exact → contains → contained), author match, and whether a description/cover exists. Results are sorted high-to-low.
8. **De-duplication.** For ISBN lookups, `dedupeScored` collapses results that share an ISBN (or title+first-author key), keeping the highest-scoring copy. Free-text **search** passes `dedupe: false` so every provider's hit stays visible for manual comparison.
9. **Merging.** `mergeNormalized` builds one combined record field-by-field: each field takes the first non-empty value in **priority order** (see below), with score as the tie-breaker; `categories` are unioned. The merged record's provider is `"merged"`.

Every response also includes a per-provider status array (`{ provider, ok, count, error }`) so the UI can show which sources answered, how many hits each returned, and whether any timed out or were `not_configured`.

## Priority resolution

When providers disagree, priority decides which value wins. `resolveMetadataPriority` (`priority.ts`) resolves the order from (first usable source wins):

1. **Explicit request** — the `providers=` CSV on a search or ISBN lookup.
2. **Library override** — a library's stored `provider_priority`.
3. **Global setting** — `app_settings['metadata.provider_priority']`.
4. **Registry order (default)** — `google_books, open_library, hardcover, crossref, openalex, gutendex, loc`.

Candidates that are unknown or disabled are dropped, and if a source yields nothing usable the resolver falls through to the next one — so a stale override can never disable metadata entirely.

## Admin toggles & the metadata cache

- Only **Google Books, Open Library, and Hardcover** have admin on/off toggles (`metadataProviders` in admin settings, with toggles keyed `googleBooks`, `openLibrary`, `hardcover`). The other four are always available. All providers report `enabled: () => true` at the registry level; Hardcover simply **throws `not_configured` at query time** when its token is missing, which surfaces as a skipped provider rather than a hard error.
- Responses are cached in the `metadata_cache` table. Its `provider` column `CHECK` constraint permits only `google_books`, `open_library`, `hardcover`, and `merged` — so only those four are cached. Distinct provider **sets** produce distinct cache keys (`providerSetKeyForIds`), so toggling providers does not serve stale cross-set results.

## Adding a new provider

A provider is a single file plus one registry line. Routes and the UI read the provider list from the registry, so nothing else needs hard-coding.

**1. Create the provider file** — `worker/src/lib/metadata/providers/<name>.ts`:

```ts
import type { Env, NormalizedMetadataDto } from "../../../types";
import { defineProvider, getJson, sanitizeTags } from "../shared";
import type { MetadataQuery } from "../types";

async function queryMyProvider(
  env: Env,
  query: MetadataQuery,
): Promise<NormalizedMetadataDto[]> {
  // Build the request. Use query.isbn for ISBN lookups, query.q / title+author
  // for free-text search. Respect query.limit.
  const url = new URL("https://api.example.org/books");
  url.searchParams.set("q", query.isbn ?? query.q ?? query.title ?? "");

  // getJson sets the shared User-Agent and 5s timeout. Pass attempts: 1 if the
  // upstream dislikes retries.
  const data = (await getJson(url.toString(), { attempts: 2 })) as {
    items?: Array<{ title?: string; authors?: string[] }>;
  };

  return (data.items ?? [])
    .filter((item): item is Required<typeof item> => Boolean(item.title))
    .map((item) => ({
      provider: "my_provider",
      providerId: null,
      title: item.title,
      subtitle: null,
      authors: item.authors ?? [],
      isbn: null,
      publisher: null,
      publishedDate: null,
      description: null,
      language: null,
      pageCount: null,
      series: null,
      seriesIndex: null,
      categories: sanitizeTags([]),
      coverUrl: null,
      score: 0, // scoring is applied centrally by scoreAll()
    }));
}

export const myProvider = defineProvider({
  id: "my_provider",                // must be unique; used as the registry key
  label: "My Provider",             // shown in the UI chips/status list
  enabled: () => true,              // or check env for a token
  search: (env, query) => queryMyProvider(env, query),
  lookupByIsbn: (env, isbn) => queryMyProvider(env, { isbn, limit: 5 }),
  allowedCoverHosts: ["covers.example.org", "*.example.org"],
});
```

**2. Register it** — `worker/src/lib/metadata/registry.ts`:

```ts
import { myProvider } from "./providers/my-provider";

export const PROVIDER_REGISTRY: Record<string, MetadataProvider> = {
  // …existing entries…
  my_provider: myProvider,
};
```

**3. (Optional) export it** from `worker/src/lib/metadata/index.ts` alongside the others if you want barrel access.

**4. Typecheck:** `cd worker && npx tsc --noEmit`.

Notes:
- `id` is the internal key (snake_case); `label` is the human-facing name.
- `allowedCoverHosts` gates which cover URLs the server will fetch. Use an exact host (`"host"`) or a subdomain wildcard (`"*.suffix"`); entries from all providers are unioned by `getAllowedCoverHosts()`. **Never** widen this to an unknown host — it protects against SSRF.
- If your provider needs a key, add the variable to `worker/src/types.ts` (`Env`), `worker/wrangler.toml` docs, and `worker/.dev.vars.example`, and gate `enabled()` (or throw `not_configured`) accordingly.
- Set `attempts: 1` in `getJson` for upstreams that rate-limit aggressively on retries.

## Related

- [API Reference → Metadata](./api-reference.md#metadata) — request/response shapes for search and ISBN lookup.
- [Architecture → Metadata](./architecture.md) — how the aggregation modules fit into the Worker.
- [User Guide → Editing metadata](./user-guide.md) — the end-user metadata workflow and provider chips.
