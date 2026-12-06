/**
 * Metadata provider contract shared by the registry and every provider plugin.
 *
 * Providers implement `MetadataProvider`; the registry maps ids to instances.
 * New providers only need a file under `providers/` plus one registry entry.
 */

import type {
  Env,
  MetadataCandidateDto,
  MetadataProviderStatus,
  NormalizedMetadataDto,
  ProviderId,
} from "../../types";

/** Open union: the built-in provider names plus any custom provider id. */
export type { ProviderId };

/** Normalized query shared by ISBN lookups and free-text searches. */
export interface MetadataQuery {
  isbn?: string | null;
  q?: string | null;
  title?: string | null;
  author?: string | null;
  limit: number;
}

/** Legacy per-provider toggles (kept for the compatibility aggregator). */
export interface ProviderToggles {
  googleBooks: boolean;
  openLibrary: boolean;
  hardcover: boolean;
}

export interface MetadataProvider {
  readonly id: ProviderId;
  readonly label: string;
  enabled(env: Env): boolean;
  search(env: Env, query: MetadataQuery): Promise<NormalizedMetadataDto[]>;
  lookupByIsbn(env: Env, isbn: string): Promise<NormalizedMetadataDto[]>;
  /** Allowed cover hosts: an exact "host" or a "*.suffix" wildcard. */
  readonly allowedCoverHosts: readonly string[];
}

export interface ProviderResponse {
  provider: ProviderId;
  ok: boolean;
  results: NormalizedMetadataDto[];
  error: string | null;
}

export interface AggregateResult {
  results: MetadataCandidateDto[];
  merged: NormalizedMetadataDto | null;
  providers: MetadataProviderStatus[];
  /** True when at least one enabled provider answered successfully. */
  anyOk: boolean;
}
