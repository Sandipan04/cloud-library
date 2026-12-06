/** Per-user settings including password change. */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../types";
import { hashPassword, verifyPassword } from "../lib/crypto";
import { pbkdf2Iterations } from "../lib/env";
import { ApiError } from "../lib/errors";
import { iso } from "../lib/response";
import {
  createSession,
  destroySession,
} from "../lib/session";
import {
  loadUserSettings,
  updateUserSettings,
} from "../lib/settings";
import {
  getUserById,
  revokeUserSessions,
  toPublicUser,
} from "../lib/users";
import {
  passwordSchema,
  readJson,
  userSettingsPatchSchema,
} from "../lib/validation";
import {
  requireAuth,
  requireSession,
  resolveSession,
} from "../middleware/auth";

const passwordChangeSchema = z
  .object({
    currentPassword: z.string().min(1).max(1000),
    newPassword: passwordSchema,
  })
  .strict();

export const settingsRoutes = new Hono<AppEnv>();

settingsRoutes.get("/", resolveSession, requireSession, async (c) => {
  const settings = await loadUserSettings(c.env, c.get("user").id);
  return c.json({ data: settings }, 200);
});

settingsRoutes.patch("/", resolveSession, requireAuth, async (c) => {
  const body = await readJson<z.infer<typeof userSettingsPatchSchema>>(
    c,
    userSettingsPatchSchema,
  );
  const settings = await updateUserSettings(c.env, c.get("user").id, body);
  return c.json({ data: settings }, 200);
});

settingsRoutes.post("/password", resolveSession, requireSession, async (c) => {
  const user = c.get("user");
  const session = c.get("session");
  const body = await readJson<z.infer<typeof passwordChangeSchema>>(
    c,
    passwordChangeSchema,
  );

  const row = await getUserById(c.env, user.id);
  if (!row) throw new ApiError(401, "UNAUTHENTICATED", "Authentication required.");

  const currentValid = await verifyPassword(
    body.currentPassword,
    row.password_salt,
    row.password_hash,
    row.password_iterations,
  );
  if (!currentValid) {
    throw new ApiError(401, "INVALID_CREDENTIALS", "Current password is incorrect.");
  }

  const reusing = await verifyPassword(
    body.newPassword,
    row.password_salt,
    row.password_hash,
    row.password_iterations,
  );
  if (reusing) {
    throw new ApiError(422, "VALIDATION_ERROR", "One or more fields are invalid.", [
      { field: "newPassword", message: "New password must differ from the current one." },
    ]);
  }

  const hash = await hashPassword(body.newPassword, pbkdf2Iterations(c.env));
  const now = Date.now();

  await c.env.DB.prepare(
    `UPDATE users
        SET password_hash = ?, password_salt = ?, password_iterations = ?,
            password_algorithm = 'PBKDF2-SHA256', must_change_password = 0,
            updated_at = ?
      WHERE id = ?`,
  )
    .bind(hash.hash, hash.salt, hash.iterations, now, user.id)
    .run();

  // Revoke every other session, then rotate the current one.
  await revokeUserSessions(c.env, user.id, session.id);
  await destroySession(c.env, session.id);
  const rotated = await createSession(c, user.id);

  const updated = await getUserById(c.env, user.id);
  return c.json(
    {
      data: {
        user: toPublicUser(updated as NonNullable<typeof updated>),
        session: { expiresAt: iso(rotated.expiresAt) },
      },
    },
    200,
  );
});
