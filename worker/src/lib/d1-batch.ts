/**
 * D1 batching helpers.
 *
 * Cloudflare D1 accepts a bounded number of statements per `batch()` call and a
 * bounded number of bound parameters per statement. These helpers keep every
 * call comfortably inside those limits so bulk metadata edits and duplicate
 * merges stay reliable.
 */

import type { Env } from "../types";

/** Maximum statements per `DB.batch()` call (project ceiling is 100). */
export const D1_BATCH_LIMIT = 100;

/**
 * Maximum ids per `IN (...)` clause. D1 caps bound parameters per statement at
 * ~100, so callers that also bind a fixed id/args keep this conservative.
 */
export const ID_CHUNK = 90;

/** Split a list into fixed-size slices (last slice may be smaller). */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/** Build a `?, ?, ...` placeholder list for an `IN (...)` clause. */
export function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
}

/**
 * Execute prepared statements in sequential batches of at most
 * `D1_BATCH_LIMIT`, preserving statement order across batch boundaries. Returns
 * the total number of rows changed (sum of each result's `meta.changes`).
 */
export async function runBatched(
  env: Env,
  statements: readonly D1PreparedStatement[],
): Promise<number> {
  let changes = 0;
  for (const batch of chunk(statements, D1_BATCH_LIMIT)) {
    if (batch.length === 0) continue;
    const results = await env.DB.batch(batch);
    for (const result of results) {
      changes += result.meta.changes ?? 0;
    }
  }
  return changes;
}
