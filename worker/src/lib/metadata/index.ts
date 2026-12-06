/**
 * Metadata module public surface.
 *
 * Re-exports the provider contract, shared helpers, registry and each built-in
 * provider, and exposes the aggregator entrypoints used by the routes.
 */

import type { Env, MetadataCandidateDto, NormalizedMetadataDto, ProviderId } from "../../types";
import type {
  AggregateResult,
  MetadataQuery,
  ProviderResponse,
  ProviderToggles,
} from "./types";
import {
  configureMetadataUserAgent,
  dedupeScored,
  mergeNormalized,
  providerErrorCode,
  runProvider,
  sanitizeTags,
  scoreAll,
} from "./shared";
import { PROVIDER_REGISTRY } from "./registry";

export * from "./types";
export * from "./shared";
export * from "./registry";
export * from "./priority";
export * from "./fields";
export * from "./providers/google-books";
export * from "./providers/open-library";
export * from "./providers/hardcover";
export * from "./providers/crossref";
export * from "./providers/openalex";
export * from "./providers/gutendex";
export * from "./providers/loc";

/* ------------------------------------------------------------------------- */
/* Aggregation                                                               */
/* ------------------------------------------------------------------------- */

/**
 * Query the given providers in parallel and aggregate the responses.
 *
 * `priority` (defaults to the requested id order) decides which provider wins
 * when merging overlapping fields. Providers that are disabled or unknown are
 * skipped. A single provider failure never fails the whole lookup.
 */
export async function aggregateMetadataByIds(
  env: Env,
  ids: readonly string[],
  query: MetadataQuery,
  priority?: readonly string[],
  options: { dedupe?: boolean } = {},
): Promise<AggregateResult> {
  const requested = [...new Set(ids)];
  // Apply any METADATA_USER_AGENT / METADATA_CONTACT_EMAIL overrides once per
  // aggregation before providers start making outbound requests.
  configureMetadataUserAgent(env);
  const tasks: Array<{ id: ProviderId; run: Promise<ProviderResponse> }> = [];

  for (const id of requested) {
    const provider = PROVIDER_REGISTRY[id];
    if (!provider || !provider.enabled(env)) continue;
    tasks.push({
      id,
      run: runProvider(id, () =>
        query.isbn
          ? provider.lookupByIsbn(env, query.isbn)
          : provider.search(env, query),
      ),
    });
  }

  const settled = await Promise.allSettled(tasks.map((task) => task.run));
  const responses: ProviderResponse[] = settled.map((entry, index) => {
    if (entry.status === "fulfilled") return entry.value;
    // `runProvider` never rejects, but keep a defensive fallback.
    return {
      provider: tasks[index]!.id,
      ok: false,
      results: [],
      error: providerErrorCode(entry.reason),
    };
  });

  const order = priority && priority.length > 0 ? priority : requested;

  const scored = scoreAll(
    responses.flatMap((response) => response.results),
    query,
  );
  // Search surfaces every provider's results so the user can compare manually;
  // ISBN lookups keep the de-duplicated best-per-work behaviour.
  const ordered = options.dedupe === false ? scored : dedupeScored(scored);
  const results = ordered.map(toCandidate);

  return {
    results,
    merged: mergeNormalized(scored, order),
    providers: responses.map((response) => ({
      provider: response.provider,
      ok: response.ok,
      count: response.results.length,
      error: response.error,
    })),
    anyOk: responses.some((response) => response.ok),
  };
}

/** Decorate a normalized result with the fields the picker renders directly. */
function toCandidate(result: NormalizedMetadataDto): MetadataCandidateDto {
  return {
    ...result,
    providerLabel: PROVIDER_REGISTRY[result.provider]?.label ?? result.provider,
    externalId: result.providerId ?? null,
    tags: sanitizeTags(result.categories),
  };
}

/** Stable provider-set token used in cache keys (toggle form). */
export function providerSetKey(toggles: ProviderToggles): string {
  return `${toggles.googleBooks ? 1 : 0}${toggles.openLibrary ? 1 : 0}${
    toggles.hardcover ? 1 : 0
  }`;
}

/** Stable provider-set token used in cache keys (sorted id form). */
export function providerSetKeyForIds(ids: readonly string[]): string {
  return [...new Set(ids)].sort().join(",");
}

/** Compatibility wrapper over the legacy toggle shape. */
export async function aggregateMetadata(
  env: Env,
  toggles: ProviderToggles,
  query: MetadataQuery,
): Promise<AggregateResult> {
  const ids: string[] = [];
  if (toggles.googleBooks) ids.push("google_books");
  if (toggles.openLibrary) ids.push("open_library");
  if (toggles.hardcover) ids.push("hardcover");
  return aggregateMetadataByIds(env, ids, query, ids);
}
