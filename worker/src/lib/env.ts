import type { Env } from "../types";

/** Read an integer environment value with a safe minimum. */
export function envInt(
  env: Env,
  key: string,
  fallback: number,
  minimum = 1,
): number {
  const raw = (env as unknown as Record<string, unknown>)[key];
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number.parseInt(raw, 10)
        : Number.NaN;
  return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
}

export function sessionTtlDays(env: Env): number {
  return envInt(env, "SESSION_TTL_DAYS", 30, 1);
}

export function sessionTtlSeconds(env: Env): number {
  return sessionTtlDays(env) * 86_400;
}

export function pbkdf2Iterations(env: Env): number {
  // Cloudflare Workers reject PBKDF2 iteration counts above 100,000, so clamp
  // even if a stale environment value still requests more.
  const configured = envInt(env, "PBKDF2_ITERATIONS", 100_000, 100_000);
  return Math.min(configured, 100_000);
}

export function maxBookBytes(env: Env): number {
  return envInt(env, "MAX_BOOK_BYTES", 536_870_912, 1);
}

export function maxCoverBytes(env: Env): number {
  return envInt(env, "MAX_COVER_BYTES", 10_485_760, 1);
}

export function maxBulkBytes(env: Env): number {
  return envInt(env, "MAX_BULK_BYTES", 5_368_709_120, 1);
}

export function r2BucketName(env: Env): string {
  return env.R2_BUCKET_NAME?.trim() || env.R2_BUCKET?.trim() || "cloud-library";
}
