/**
 * Authentication routes.
 *
 * There is no public registration. The first account is created through the
 * one-time setup/bootstrap endpoint; every other account is provisioned by an
 * admin through /api/admin/users.
 */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, SessionRow, UserRow } from "../types";
import {
  DUMMY_SALT,
  hashPassword,
  randomUuid,
  verifyPassword,
} from "../lib/crypto";
import { pbkdf2Iterations } from "../lib/env";
import { ApiError } from "../lib/errors";
import { iso } from "../lib/response";
import {
  clearSessionCookie,
  createSession,
  destroySession,
} from "../lib/session";
import {
  getUserByEmail,
  getUserById,
  revokeUserSessions,
  toPublicUser,
} from "../lib/users";
import {
  displayNameSchema,
  emailSchema,
  passwordSchema,
  readJson,
  slugLocalPart,
} from "../lib/validation";
import {
  requireAuth,
  requireSession,
  resolveSession,
} from "../middleware/auth";

const setupSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
    displayName: displayNameSchema.optional(),
  })
  .strict();

const loginSchema = z
  .object({
    email: emailSchema,
    password: z.string().min(1).max(1000),
  })
  .strict();

const updateMeSchema = z
  .object({
    displayName: displayNameSchema,
  })
  .strict();

export const authRoutes = new Hono<AppEnv>();

/**
 * One-time initial admin creation. The conditional `INSERT ... SELECT` makes
 * concurrent setup calls safe: only the first inserts a row, the rest see zero
 * changes and get 409.
 */
async function handleSetup(c: Parameters<typeof createSession>[0]) {
  const body = await readJson<z.infer<typeof setupSchema>>(c, setupSchema);
  const iterations = pbkdf2Iterations(c.env);
  const hash = await hashPassword(body.password, iterations);
  const id = randomUuid();
  const now = Date.now();
  const displayName = body.displayName?.trim() || slugLocalPart(body.email);

  const result = await c.env.DB.prepare(
    `INSERT INTO users
       (id, email, password_hash, password_salt, password_iterations,
        password_algorithm, display_name, role, is_active, must_change_password,
        created_at, updated_at, last_login_at)
     SELECT ?, ?, ?, ?, ?, 'PBKDF2-SHA256', ?, 'admin', 1, 0, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM users)`,
  )
    .bind(id, body.email, hash.hash, hash.salt, hash.iterations, displayName, now, now, now)
    .run();

  if ((result.meta.changes ?? 0) === 0) {
    throw new ApiError(
      409,
      "BOOTSTRAP_COMPLETE",
      "Setup has already been completed. Please sign in.",
    );
  }

  const user = await getUserById(c.env, id);
  if (!user) {
    throw new ApiError(500, "INTERNAL_ERROR", "Failed to create the initial account.");
  }

  const session = await createSession(c, user.id);
  return c.json(
    { data: { user: toPublicUser(user), session: { expiresAt: iso(session.expiresAt) } } },
    201,
  );
}

authRoutes.post("/setup", handleSetup);
// Alias matching the SPEC name for the same one-time operation.
authRoutes.post("/bootstrap", handleSetup);

authRoutes.post("/login", async (c) => {
  const body = await readJson<z.infer<typeof loginSchema>>(c, loginSchema);
  const iterations = pbkdf2Iterations(c.env);
  const row = await getUserByEmail(c.env, body.email);

  if (!row) {
    // Keep timing uniform for unknown emails.
    await hashPassword(body.password, iterations, DUMMY_SALT);
    throw new ApiError(401, "INVALID_CREDENTIALS", "Incorrect email or password.");
  }

  const valid = await verifyPassword(
    body.password,
    row.password_salt,
    row.password_hash,
    row.password_iterations,
  );
  if (!valid) {
    throw new ApiError(401, "INVALID_CREDENTIALS", "Incorrect email or password.");
  }

  if (row.is_active !== 1) {
    throw new ApiError(403, "ACCOUNT_DISABLED", "This account has been disabled.");
  }

  // Upgrade the stored hash when the target iteration count has increased.
  if (row.password_iterations < iterations) {
    const upgraded = await hashPassword(body.password, iterations);
    await c.env.DB.prepare(
      `UPDATE users
          SET password_hash = ?, password_salt = ?, password_iterations = ?,
              password_algorithm = 'PBKDF2-SHA256'
        WHERE id = ?`,
    )
      .bind(upgraded.hash, upgraded.salt, upgraded.iterations, row.id)
      .run();
    row.password_hash = upgraded.hash;
    row.password_salt = upgraded.salt;
    row.password_iterations = upgraded.iterations;
  }

  const now = Date.now();
  await c.env.DB.prepare("UPDATE users SET last_login_at = ? WHERE id = ?")
    .bind(now, row.id)
    .run();
  row.last_login_at = now;

  const session = await createSession(c, row.id);
  return c.json(
    {
      data: {
        user: toPublicUser(row),
        session: { expiresAt: iso(session.expiresAt) },
      },
    },
    200,
  );
});

authRoutes.post("/logout", resolveSession, requireSession, async (c) => {
  const session = c.get("session");
  if (session) await destroySession(c.env, session.id);
  clearSessionCookie(c);
  return c.json({ data: { loggedOut: true } }, 200);
});

authRoutes.get("/me", resolveSession, requireSession, async (c) => {
  return c.json(
    {
      data: {
        user: c.get("user"),
        session: { expiresAt: iso(c.get("session").expiresAt) },
      },
    },
    200,
  );
});

authRoutes.patch("/me", resolveSession, requireAuth, async (c) => {
  const user = c.get("user");
  const body = await readJson<z.infer<typeof updateMeSchema>>(c, updateMeSchema);
  const now = Date.now();

  await c.env.DB.prepare(
    "UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?",
  )
    .bind(body.displayName, now, user.id)
    .run();

  const updated = await getUserById(c.env, user.id);
  return c.json({ data: { user: toPublicUser(updated as UserRow) } }, 200);
});

authRoutes.get("/sessions", resolveSession, requireAuth, async (c) => {
  const user = c.get("user");
  const current = c.get("session");
  const rows = await c.env.DB.prepare(
    `SELECT * FROM sessions
      WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
      ORDER BY created_at DESC`,
  )
    .bind(user.id, Date.now())
    .all<SessionRow>();

  return c.json(
    {
      data: rows.results.map((row) => ({
        id: row.id,
        createdAt: iso(row.created_at),
        lastSeenAt: iso(row.last_seen_at),
        expiresAt: iso(row.expires_at),
        userAgent: row.user_agent,
        current: row.id === current.id,
      })),
    },
    200,
  );
});

authRoutes.delete("/sessions/:id", resolveSession, requireAuth, async (c) => {
  const user = c.get("user");
  const current = c.get("session");
  const sessionId = c.req.param("id");

  if (sessionId === current.id) {
    throw new ApiError(
      400,
      "SESSION_CURRENT",
      "Use logout to end the current session.",
    );
  }

  const result = await c.env.DB.prepare(
    "DELETE FROM sessions WHERE id = ? AND user_id = ?",
  )
    .bind(sessionId, user.id)
    .run();

  if ((result.meta.changes ?? 0) === 0) {
    throw new ApiError(404, "SESSION_NOT_FOUND", "Session not found.");
  }
  return c.body(null, 204);
});

authRoutes.post("/logout-all", resolveSession, requireAuth, async (c) => {
  const user = c.get("user");
  const current = c.get("session");
  const now = Date.now();

  const result = await c.env.DB.prepare(
    `UPDATE sessions SET revoked_at = ?
      WHERE user_id = ? AND id <> ? AND revoked_at IS NULL`,
  )
    .bind(now, user.id, current.id)
    .run();

  return c.json({ data: { revoked: result.meta.changes ?? 0 } }, 200);
});
