/** User lookup and mapping helpers. */

import type { Env, PublicUser, UserRow } from "../types";
import { iso } from "./response";

export function toPublicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    isActive: row.is_active === 1,
    mustChangePassword: row.must_change_password === 1,
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
    lastLoginAt: iso(row.last_login_at),
  };
}

export async function getUserById(env: Env, id: string): Promise<UserRow | null> {
  return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
}

export async function getUserByEmail(env: Env, email: string): Promise<UserRow | null> {
  return env.DB.prepare("SELECT * FROM users WHERE email = ?")
    .bind(email)
    .first<UserRow>();
}

/**
 * Count other active administrators. When this returns 0 the target user is the
 * last active admin and must not be demoted, disabled, or deleted.
 */
export async function countActiveAdminsExcluding(
  env: Env,
  userId: string,
): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND is_active = 1 AND id <> ?",
  )
    .bind(userId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Revoke every session for a user, optionally keeping one session id. */
export async function revokeUserSessions(
  env: Env,
  userId: string,
  keepSessionId?: string,
): Promise<void> {
  const now = Date.now();
  if (keepSessionId) {
    await env.DB.prepare(
      "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL",
    )
      .bind(now, userId, keepSessionId)
      .run();
  } else {
    await env.DB.prepare(
      "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
    )
      .bind(now, userId)
      .run();
  }
}
