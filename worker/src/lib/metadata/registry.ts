/**
 * Provider registry.
 *
 * The registry maps provider ids to instances. Adding a provider is a single
 * entry here plus its `providers/<name>.ts` file; routes and UI read the list
 * from `PROVIDER_REGISTRY` instead of hard-coding names.
 */

import type { MetadataProvider } from "./types";
import { defineProvider } from "./shared";
import { googleBooksProvider } from "./providers/google-books";
import { openLibraryProvider } from "./providers/open-library";
import { hardcoverProvider } from "./providers/hardcover";
import { crossrefProvider } from "./providers/crossref";
import { openAlexProvider } from "./providers/openalex";
import { gutendexProvider } from "./providers/gutendex";
import { locProvider } from "./providers/loc";

export { defineProvider };

export const PROVIDER_REGISTRY: Record<string, MetadataProvider> = {
  google_books: googleBooksProvider,
  open_library: openLibraryProvider,
  hardcover: hardcoverProvider,
  crossref: crossrefProvider,
  openalex: openAlexProvider,
  gutendex: gutendexProvider,
  loc: locProvider,
};

/** Look up a provider by id, returning null for unknown ids. */
export function getProvider(id: string): MetadataProvider | null {
  return Object.prototype.hasOwnProperty.call(PROVIDER_REGISTRY, id)
    ? PROVIDER_REGISTRY[id]!
    : null;
}

/** All registered providers in registration order. */
export function getProviders(): MetadataProvider[] {
  return Object.values(PROVIDER_REGISTRY);
}

/** Registered provider ids in registration order. */
export function providerIds(): string[] {
  return Object.keys(PROVIDER_REGISTRY);
}

/** Every allowed cover host (exact or "*.suffix") contributed by providers. */
export function getAllowedCoverHosts(): string[] {
  const hosts = new Set<string>();
  for (const provider of Object.values(PROVIDER_REGISTRY)) {
    for (const host of provider.allowedCoverHosts) hosts.add(host);
  }
  return [...hosts];
}
