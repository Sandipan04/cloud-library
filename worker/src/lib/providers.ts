/**
 * Backwards-compatible entrypoint.
 *
 * The provider implementation now lives in `./metadata`. Existing imports from
 * `lib/providers` keep working via this re-export.
 */

export * from "./metadata";
