/**
 * Metadata provider priority resolution.
 *
 * Precedence (first usable source wins):
 *   1. an explicit request (the `providers=` CSV on search / ISBN lookups)
 *   2. a library's `provider_priority` override
 *   3. the global `app_settings['metadata.provider_priority']` value
 *   4. the provider registry registration order
 *
 * Unknown ids and providers disabled by the registry or the admin toggles are
 * dropped. If a candidate list contains no usable ids we fall through to the
 * next source so a stale override never disables metadata entirely.
 */

import type { Env } from "../../types";
import { loadAdminSettings } from "../settings";
import { PROVIDER_REGISTRY, providerIds } from "./registry";
import type { ProviderToggles } from "./types";

/** `app_settings` key holding the global provider priority. */
export const GLOBAL_PRIORITY_KEY = "metadata.provider_priority";

/** Where a resolved provider order came from. */
export type PrioritySource = "explicit" | "library" | "global" | "default";

export interface ResolvedPriority {
  /** Effective, de-duplicated, enabled provider ids in priority order. */
  providerIds: string[];
  source: PrioritySource;
  /** The global order (or registry order when no override is stored). */
  globalProviderIds: string[];
  /** Ids that were dropped during resolution (unknown or disabled). */
  dropped: string[];
}

export interface PriorityRequest {
  /** Explicit provider ids from the request, in caller-supplied order. */
  providers?: readonly string[] | null;
  libraryId?: string | null;
  /** Pre-loaded admin toggles; avoids a second settings read when available. */
  toggles?: ProviderToggles;
}

const TOGGLE_BY_ID: Record<string, keyof ProviderToggles> = {
  google_books: "googleBooks",
  open_library: "openLibrary",
  hardcover: "hardcover",
};

/**
 * True when a provider exists, is enabled by its plugin and is not switched off
 * in the global admin settings. Custom/unregistered provider ids are rejected.
 */
export function isProviderEnabled(
  env: Env,
  id: string,
  toggles: ProviderToggles,
): boolean {
  const provider = PROVIDER_REGISTRY[id];
  if (!provider || !provider.enabled(env)) return false;
  const toggleKey = TOGGLE_BY_ID[id];
  if (toggleKey && !toggles[toggleKey]) return false;
  return true;
}

/** Parse a stored JSON array of provider ids, tolerating malformed data. */
export function parseProviderIdList(raw: unknown): string[] | null {
  if (Array.isArray(raw)) {
    return raw.filter((value): value is string => typeof value === "string");
  }
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : null;
  } catch {
    return null;
  }
}

/** Keep known provider ids, de-duplicated, preserving the supplied order. */
export function normalizeProviderIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || !Object.prototype.hasOwnProperty.call(PROVIDER_REGISTRY, id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Load the global provider priority order, or null when unset. */
export async function loadGlobalProviderIds(env: Env): Promise<string[] | null> {
  const row = await env.DB.prepare("SELECT value FROM app_settings WHERE key = ?")
    .bind(GLOBAL_PRIORITY_KEY)
    .first<{ value: string }>();
  if (!row) return null;
  return parseProviderIdList(row.value);
}

/** Load a library's provider override, or null when it inherits the global. */
export async function loadLibraryProviderIds(
  env: Env,
  libraryId: string,
): Promise<string[] | null> {
  const row = await env.DB.prepare(
    "SELECT provider_priority FROM libraries WHERE id = ?",
  )
    .bind(libraryId)
    .first<{ provider_priority: string | null }>();
  if (!row) return null;
  return parseProviderIdList(row.provider_priority);
}

function usableIds(
  env: Env,
  candidates: readonly string[],
  toggles: ProviderToggles,
  dropped: string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (isProviderEnabled(env, id, toggles)) out.push(id);
    else dropped.push(id);
  }
  return out;
}

/** Resolve the effective provider order for a metadata request. */
export async function resolveMetadataPriority(
  env: Env,
  request: PriorityRequest = {},
): Promise<ResolvedPriority> {
  const toggles =
    request.toggles ?? (await loadAdminSettings(env)).metadataProviders;
  const storedGlobal = await loadGlobalProviderIds(env);

  const globalProviderIds =
    storedGlobal === null ? providerIds() : normalizeProviderIds(storedGlobal);

  const dropped: string[] = [];
  const candidates: Array<{ source: PrioritySource; ids: readonly string[] }> = [];

  if (request.providers && request.providers.length > 0) {
    candidates.push({ source: "explicit", ids: request.providers });
  }
  if (request.libraryId) {
    const libraryIds = await loadLibraryProviderIds(env, request.libraryId);
    if (libraryIds) candidates.push({ source: "library", ids: libraryIds });
  }
  if (storedGlobal) {
    candidates.push({ source: "global", ids: storedGlobal });
  }

  for (const candidate of candidates) {
    if (candidate.ids.length === 0) continue;
    const usable = usableIds(env, candidate.ids, toggles, dropped);
    if (usable.length > 0) {
      return {
        providerIds: usable,
        source: candidate.source,
        globalProviderIds,
        dropped,
      };
    }
  }

  return {
    providerIds: usableIds(env, providerIds(), toggles, dropped),
    source: "default",
    globalProviderIds,
    dropped,
  };
}
