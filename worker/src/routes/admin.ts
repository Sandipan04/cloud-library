/** Admin-only user management, global settings, and statistics. */

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, UserRow } from "../types";
import {
  hashPassword,
  randomPassword,
  randomUuid,
} from "../lib/crypto";
import { pbkdf2Iterations } from "../lib/env";
import { ApiError, isUniqueViolation } from "../lib/errors";
import { ok, paginated } from "../lib/response";
import {
  loadAdminSettings,
  updateAdminSettings,
} from "../lib/settings";
import {
  countActiveAdminsExcluding,
  getUserById,
  revokeUserSessions,
  toPublicUser,
} from "../lib/users";
import {
  displayNameSchema,
  emailSchema,
  escapeLike,
  passwordSchema,
  readJson,
  readQuery,
  roleSchema,
  slugLocalPart,
} from "../lib/validation";
import {
  requireAdmin,
  requireAuth,
  resolveSession,
} from "../middleware/auth";

const userListQuerySchema = z
  .object({
    q: z.string().trim().max(200).optional(),
    role: roleSchema.optional(),
    isActive: z.enum(["true", "false", "1", "0"]).optional(),
    page: z.coerce.number().int().min(1).optional(),
    perPage: z.coerce.number().int().min(1).max(100).optional(),
  });

const createUserSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
    displayName: displayNameSchema.optional(),
    role: roleSchema.optional(),
    mustChangePassword: z.boolean().optional(),
  })
  .strict();

const updateUserSchema = z
  .object({
    displayName: displayNameSchema.optional(),
    role: roleSchema.optional(),
    isActive: z.boolean().optional(),
    mustChangePassword: z.boolean().optional(),
    password: passwordSchema.optional(),
  })
  .strict();

const resetPasswordSchema = z
  .object({
    password: passwordSchema.optional(),
    requireChange: z.boolean().optional(),
  })
  .strict();

const adminSettingsPatchSchema = z
  .object({
    library: z
      .object({ name: z.string().trim().min(1).max(100) })
      .strict()
      .optional(),
    metadataProviders: z
      .object({
        googleBooks: z.boolean().optional(),
        openLibrary: z.boolean().optional(),
        hardcover: z.boolean().optional(),
      })
      .strict()
      .optional(),
    emailRelay: z
      .object({
        enabled: z.boolean().optional(),
        fromName: z.string().trim().min(1).max(100).optional(),
      })
      .strict()
      .optional(),
    sharing: z
      .object({
        defaultExpiryDays: z.number().int().min(1).max(3650).optional(),
        maxExpiryDays: z.number().int().min(1).max(3650).optional(),
      })
      .strict()
      .optional(),
    uploads: z
      .object({ bulkMaxFiles: z.number().int().min(1).max(200) })
      .strict()
      .optional(),
  })
  .strict();

export const adminRoutes = new Hono<AppEnv>();

// Every admin route runs the full session + admin checks.
adminRoutes.use("*", resolveSession, requireAuth, requireAdmin);

const LAST_ADMIN: [403, string, string] = [
  403,
  "LAST_ADMIN",
  "At least one active administrator must remain.",
];

adminRoutes.get("/users", async (c) => {
  const query = readQuery<z.infer<typeof userListQuerySchema>>(
    c,
    userListQuerySchema,
  );
  const page = query.page ?? 1;
  const perPage = query.perPage ?? 24;

  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (query.q) {
    const like = `%${escapeLike(query.q)}%`;
    clauses.push("(email LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')");
    params.push(like, like);
  }
  if (query.role) {
    clauses.push("role = ?");
    params.push(query.role);
  }
  if (query.isActive !== undefined) {
    clauses.push("is_active = ?");
    params.push(query.isActive === "true" || query.isActive === "1" ? 1 : 0);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

  const [rows, count] = await Promise.all([
    c.env.DB.prepare(
      `SELECT * FROM users ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    )
      .bind(...params, perPage, (page - 1) * perPage)
      .all<UserRow>(),
    c.env.DB.prepare(`SELECT COUNT(*) AS total FROM users ${where}`)
      .bind(...params)
      .first<{ total: number }>(),
  ]);

  return paginated(
    c,
    rows.results.map(toPublicUser),
    page,
    perPage,
    count?.total ?? 0,
  );
});

adminRoutes.post("/users", async (c) => {
  const body = await readJson<z.infer<typeof createUserSchema>>(c, createUserSchema);
  const hash = await hashPassword(body.password, pbkdf2Iterations(c.env));
  const id = randomUuid();
  const now = Date.now();
  const displayName = body.displayName?.trim() || slugLocalPart(body.email);
  const role = body.role ?? "user";
  const mustChange = body.mustChangePassword ?? true;

  try {
    await c.env.DB.prepare(
      `INSERT INTO users
         (id, email, password_hash, password_salt, password_iterations,
          password_algorithm, display_name, role, is_active, must_change_password,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'PBKDF2-SHA256', ?, ?, 1, ?, ?, ?)`,
    )
      .bind(
        id,
        body.email,
        hash.hash,
        hash.salt,
        hash.iterations,
        displayName,
        role,
        mustChange ? 1 : 0,
        now,
        now,
      )
      .run();
  } catch (error) {
    if (isUniqueViolation(error, "users.email")) {
      throw new ApiError(409, "EMAIL_IN_USE", "An account with that email already exists.");
    }
    throw error;
  }

  const user = await getUserById(c.env, id);
  return c.json({ data: toPublicUser(user as UserRow) }, 201);
});

adminRoutes.patch("/users/:id", async (c) => {
  const caller = c.get("user");
  const targetId = c.req.param("id");
  const target = await getUserById(c.env, targetId);
  if (!target) throw new ApiError(404, "USER_NOT_FOUND", "User not found.");

  const body = await readJson<z.infer<typeof updateUserSchema>>(c, updateUserSchema);
  const isSelf = target.id === caller.id;

  const demoting = body.role !== undefined && body.role !== target.role && target.role === "admin";
  if (demoting) {
    if (isSelf) {
      throw new ApiError(403, "FORBIDDEN", "You cannot demote your own account.");
    }
    if ((await countActiveAdminsExcluding(c.env, target.id)) === 0) {
      throw new ApiError(...LAST_ADMIN);
    }
  }

  const disabling = body.isActive === false && target.is_active === 1;
  if (disabling) {
    if (isSelf) {
      throw new ApiError(403, "FORBIDDEN", "You cannot disable your own account.");
    }
    if (target.role === "admin" && (await countActiveAdminsExcluding(c.env, target.id)) === 0) {
      throw new ApiError(...LAST_ADMIN);
    }
  }

  const updates: string[] = [];
  const params: Array<string | number | null> = [];
  const now = Date.now();

  if (body.displayName !== undefined) {
    updates.push("display_name = ?");
    params.push(body.displayName);
  }
  if (body.role !== undefined) {
    updates.push("role = ?");
    params.push(body.role);
  }
  if (body.isActive !== undefined) {
    updates.push("is_active = ?");
    params.push(body.isActive ? 1 : 0);
  }
  if (body.mustChangePassword !== undefined) {
    updates.push("must_change_password = ?");
    params.push(body.mustChangePassword ? 1 : 0);
  }

  if (body.password !== undefined) {
    const hash = await hashPassword(body.password, pbkdf2Iterations(c.env));
    updates.push(
      "password_hash = ?",
      "password_salt = ?",
      "password_iterations = ?",
      "password_algorithm = 'PBKDF2-SHA256'",
    );
    params.push(hash.hash, hash.salt, hash.iterations);
    if (body.mustChangePassword === undefined) {
      updates.push("must_change_password = ?");
      params.push(1);
    }
  }

  if (updates.length > 0) {
    updates.push("updated_at = ?");
    params.push(now);
    await c.env.DB.prepare(
      `UPDATE users SET ${updates.join(", ")} WHERE id = ?`,
    )
      .bind(...params, target.id)
      .run();
  }

  if (body.password !== undefined || disabling) {
    await revokeUserSessions(c.env, target.id);
  }

  const updated = await getUserById(c.env, target.id);
  return c.json({ data: toPublicUser(updated as UserRow) }, 200);
});

adminRoutes.post("/users/:id/reset-password", async (c) => {
  const targetId = c.req.param("id");
  const target = await getUserById(c.env, targetId);
  if (!target) throw new ApiError(404, "USER_NOT_FOUND", "User not found.");

  const body = await readJson<z.infer<typeof resetPasswordSchema>>(
    c,
    resetPasswordSchema,
  );
  const generated = body.password === undefined;
  const password = body.password ?? randomPassword(20);
  const requireChange = body.requireChange ?? true;

  const hash = await hashPassword(password, pbkdf2Iterations(c.env));
  await c.env.DB.prepare(
    `UPDATE users
        SET password_hash = ?, password_salt = ?, password_iterations = ?,
            password_algorithm = 'PBKDF2-SHA256', must_change_password = ?,
            updated_at = ?
      WHERE id = ?`,
  )
    .bind(
      hash.hash,
      hash.salt,
      hash.iterations,
      requireChange ? 1 : 0,
      Date.now(),
      target.id,
    )
    .run();

  await revokeUserSessions(c.env, target.id);

  const updated = await getUserById(c.env, target.id);
  const data: Record<string, unknown> = { user: toPublicUser(updated as UserRow) };
  if (generated) data.temporaryPassword = password;
  return c.json({ data }, 200);
});

adminRoutes.delete("/users/:id", async (c) => {
  const caller = c.get("user");
  const targetId = c.req.param("id");
  const target = await getUserById(c.env, targetId);
  if (!target) throw new ApiError(404, "USER_NOT_FOUND", "User not found.");

  if (target.id === caller.id) {
    throw new ApiError(403, "FORBIDDEN", "You cannot delete your own account.");
  }
  if (
    target.role === "admin" &&
    target.is_active === 1 &&
    (await countActiveAdminsExcluding(c.env, target.id)) === 0
  ) {
    throw new ApiError(...LAST_ADMIN);
  }

  await c.env.DB.prepare("DELETE FROM users WHERE id = ?").bind(target.id).run();
  return c.body(null, 204);
});

adminRoutes.get("/settings", async (c) => {
  return ok(c, await loadAdminSettings(c.env));
});

adminRoutes.patch("/settings", async (c) => {
  const caller = c.get("user");
  const body = await readJson<z.infer<typeof adminSettingsPatchSchema>>(
    c,
    adminSettingsPatchSchema,
  );

  try {
    const settings = await updateAdminSettings(c.env, caller.id, body);
    return c.json({ data: settings }, 200);
  } catch (error) {
    if (error instanceof Error && error.message === "DEFAULT_EXPIRY_EXCEEDS_MAX") {
      throw new ApiError(422, "VALIDATION_ERROR", "One or more fields are invalid.", [
        {
          field: "sharing.defaultExpiryDays",
          message: "Default expiry must not exceed the maximum expiry.",
        },
      ]);
    }
    if (error instanceof Error && error.message === "EMAIL_RELAY_NOT_CONFIGURED") {
      throw new ApiError(
        409,
        "EMAIL_RELAY_NOT_CONFIGURED",
        "An email webhook must be configured before enabling the relay.",
      );
    }
    throw error;
  }
});

adminRoutes.get("/stats", async (c) => {
  const now = Date.now();
  const [
    usersTotal,
    usersActive,
    usersAdmins,
    booksTotal,
    byFormat,
    storage,
    activeShares,
    pendingUploads,
    shelves,
    annotations,
    bookmarks,
  ] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE is_active = 1").first<{ n: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").first<{ n: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM books").first<{ n: number }>(),
    c.env.DB.prepare("SELECT format, COUNT(*) AS n FROM books GROUP BY format").all<{
      format: string;
      n: number;
    }>(),
    c.env.DB.prepare("SELECT COALESCE(SUM(file_size), 0) AS n FROM books").first<{ n: number }>(),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM share_links WHERE revoked_at IS NULL AND expires_at > ?",
    )
      .bind(now)
      .first<{ n: number }>(),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM upload_intents WHERE status = 'pending' AND expires_at > ?",
    )
      .bind(now)
      .first<{ n: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM shelves").first<{ n: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM annotations").first<{ n: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM bookmarks").first<{ n: number }>(),
  ]);

  const counts = { epub: 0, pdf: 0, cbz: 0 };
  for (const row of byFormat.results) {
    if (row.format === "epub" || row.format === "pdf" || row.format === "cbz") {
      counts[row.format] = row.n;
    }
  }

  return c.json(
    {
      data: {
        users: {
          total: usersTotal?.n ?? 0,
          active: usersActive?.n ?? 0,
          admins: usersAdmins?.n ?? 0,
        },
        books: { total: booksTotal?.n ?? 0, byFormat: counts },
        storageBytes: storage?.n ?? 0,
        activeShares: activeShares?.n ?? 0,
        pendingUploads: pendingUploads?.n ?? 0,
        shelves: shelves?.n ?? 0,
        annotations: annotations?.n ?? 0,
        bookmarks: bookmarks?.n ?? 0,
      },
    },
    200,
  );
});
