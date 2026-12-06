/**
 * Session resolution and authorization middleware.
 *
 * `resolveSession` loads the D1-backed session and active user. `requireSession`
 * asserts a user is present, `requireAuth` additionally enforces the
 * must-change-password gate, and `requireAdmin` enforces the admin role.
 */

import type { MiddlewareHandler } from "hono";
import type { AppEnv, SessionUserRow } from "../types";
import { sha256Hex } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import {
  readSessionToken,
} from "../lib/session";
import { toPublicUser } from "../lib/users";

const LAST_SEEN_INTERVAL_MS = 3_600_000; // 1 hour

export const resolveSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  // Several routers are mounted on the same prefix (e.g. /api/books); avoid
  // re-querying D1 for a session that an earlier middleware already resolved.
  if (c.get("user")) {
    await next();
    return;
  }

  const token = readSessionToken(c);
  if (!token) {
    await next();
    return;
  }

  const sessionId = await sha256Hex(token);
  const row = await c.env.DB.prepare(
    `SELECT u.*,
            s.id         AS session_id,
            s.expires_at AS session_expires_at,
            s.last_seen_at AS session_last_seen_at,
            s.revoked_at AS session_revoked_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.id = ?`,
  )
    .bind(sessionId)
    .first<SessionUserRow>();

  const now = Date.now();
  if (!row || row.session_revoked_at !== null || row.session_expires_at <= now) {
    throw new ApiError(401, "SESSION_EXPIRED", "Your session has expired. Please sign in again.");
  }

  if (row.is_active !== 1) {
    await c.env.DB.prepare(
      "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
    )
      .bind(now, row.id)
      .run();
    throw new ApiError(403, "ACCOUNT_DISABLED", "This account has been disabled.");
  }

  c.set("user", toPublicUser(row));
  c.set("session", { id: row.session_id, expiresAt: row.session_expires_at });

  if (now - row.session_last_seen_at > LAST_SEEN_INTERVAL_MS) {
    await c.env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?")
      .bind(now, row.session_id)
      .run();
  }

  await next();
};

/** Require a resolved session, but allow it while a password change is pending. */
export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get("user")) {
    throw new ApiError(401, "UNAUTHENTICATED", "Authentication required.");
  }
  await next();
};

/** Require an active session that is allowed to perform normal actions. */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get("user");
  if (!user) {
    throw new ApiError(401, "UNAUTHENTICATED", "Authentication required.");
  }
  if (user.mustChangePassword) {
    throw new ApiError(
      403,
      "PASSWORD_CHANGE_REQUIRED",
      "You must change your password before continuing.",
    );
  }
  await next();
};

/** Require an admin account. Runs after `requireAuth`. */
export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get("user");
  if (!user) {
    throw new ApiError(401, "UNAUTHENTICATED", "Authentication required.");
  }
  if (user.role !== "admin") {
    throw new ApiError(403, "FORBIDDEN", "Administrator access required.");
  }
  await next();
};
