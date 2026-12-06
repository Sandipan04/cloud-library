/**
 * Cross-cutting request hardening: request ids, security headers, JSON body
 * limits, Origin/Referer CSRF checks, and same-origin CORS for local dev.
 */

import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../types";
import { randomUuid } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { isSecureRequest } from "../lib/session";

const MAX_JSON_BYTES = 1_048_576; // 1 MiB
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function allowedOrigins(c: Context<AppEnv>): string[] {
  const raw = c.env.APP_ORIGIN?.trim();
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function appendVary(headers: Headers, value: string): void {
  const current = headers.get("Vary");
  if (!current) {
    headers.set("Vary", value);
  } else if (!current.split(",").some((part) => part.trim().toLowerCase() === value.toLowerCase())) {
    headers.set("Vary", `${current}, ${value}`);
  }
}

/** Apply the standard response headers. Safe to call on errors and 304s. */
export function applySecurityHeaders(c: Context<AppEnv>, response: Response): Response {
  const headers = response.headers;
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");

  const requestId = c.get("requestId");
  if (requestId) headers.set("X-Request-Id", requestId);

  if (isSecureRequest(c)) {
    headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }

  const path = new URL(c.req.url).pathname;
  if (
    path.startsWith("/api/auth") ||
    path.startsWith("/api/admin") ||
    path.startsWith("/api/settings") ||
    path.endsWith("/download") ||
    path.endsWith("/download-manifest") ||
    path === "/api/uploads/presign"
  ) {
    headers.set("Cache-Control", "no-store");
  }

  const origin = c.req.header("origin");
  if (origin && allowedOrigins(c).includes(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
    appendVary(headers, "Origin");
  }

  return response;
}

export const securityMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set("requestId", randomUuid());

  const contentLength = Number(c.req.header("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BYTES) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Request body must be 1 MiB or smaller.");
  }

  if (c.req.method === "OPTIONS") {
    const preflight = new Response(null, { status: 204 });
    preflight.headers.set(
      "Access-Control-Allow-Methods",
      "GET, POST, PATCH, PUT, DELETE, OPTIONS",
    );
    preflight.headers.set("Access-Control-Allow-Headers", "Content-Type, Idempotency-Key");
    preflight.headers.set("Access-Control-Max-Age", "3600");
    return applySecurityHeaders(c, preflight);
  }

  if (UNSAFE_METHODS.has(c.req.method)) {
    assertSameOrigin(c);
  }

  await next();
  applySecurityHeaders(c, c.res);
};

function assertSameOrigin(c: Context<AppEnv>): void {
  if (c.req.header("sec-fetch-site") === "cross-site") {
    throw new ApiError(403, "FORBIDDEN", "Cross-site requests are not allowed.");
  }

  const origins = allowedOrigins(c);
  if (origins.length === 0) return; // local setup without APP_ORIGIN configured

  const originHeader = c.req.header("origin");
  let source = originHeader;
  if (!source) {
    const referer = c.req.header("referer");
    if (referer) {
      try {
        source = new URL(referer).origin;
      } catch {
        source = undefined;
      }
    }
  }

  if (!source || !origins.includes(source)) {
    throw new ApiError(403, "FORBIDDEN", "Request origin is not allowed.");
  }
}
