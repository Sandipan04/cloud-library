/** Server-side session creation and cookie handling. */

import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Context } from "hono";
import type { AppEnv, Env } from "../types";
import { randomToken, sha256Hex } from "./crypto";
import { sessionTtlSeconds } from "./env";

export const SESSION_COOKIE = "cl_session";

export interface CreatedSession {
  id: string;
  token: string;
  expiresAt: number;
}

export interface RequestMeta {
  userAgent: string | null;
  ipHash: string | null;
}

/** True when the request (or configured app origin) is served over HTTPS. */
export function isSecureRequest(c: Context<AppEnv>): boolean {
  if (new URL(c.req.url).protocol === "https:") return true;
  const origin = c.env.APP_ORIGIN?.trim();
  return Boolean(origin && origin.startsWith("https://"));
}

export async function requestMeta(c: Context<AppEnv>): Promise<RequestMeta> {
  const userAgent = c.req.header("user-agent")?.slice(0, 512) ?? null;
  const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for");
  const ipHash = ip ? await sha256Hex(ip.split(",")[0]!.trim()) : null;
  return { userAgent, ipHash };
}

export function readSessionToken(c: Context<AppEnv>): string | undefined {
  return getCookie(c, SESSION_COOKIE);
}

export function clearSessionCookie(c: Context<AppEnv>): void {
  deleteCookie(c, SESSION_COOKIE, {
    path: "/",
    secure: isSecureRequest(c),
    sameSite: "Lax",
  });
}

/**
 * Create a session row (keyed by SHA-256 of the raw token), set the HttpOnly
 * cookie, and return the token plus the absolute expiry.
 */
export async function createSession(
  c: Context<AppEnv>,
  userId: string,
): Promise<CreatedSession> {
  const token = randomToken(32);
  const id = await sha256Hex(token);
  const now = Date.now();
  const ttlSeconds = sessionTtlSeconds(c.env);
  const expiresAt = now + ttlSeconds * 1000;
  const meta = await requestMeta(c);

  await c.env.DB.prepare(
    `INSERT INTO sessions
       (id, user_id, created_at, last_seen_at, expires_at, user_agent, ip_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, userId, now, now, expiresAt, meta.userAgent, meta.ipHash)
    .run();

  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: isSecureRequest(c),
    sameSite: "Lax",
    path: "/",
    maxAge: ttlSeconds,
  });

  return { id, token, expiresAt };
}

/** Delete the current session row (logout). */
export async function destroySession(env: Env, sessionId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionId).run();
}
