/**
 * Cloud Library Worker entrypoint.
 *
 * All API routes live under /api. The frontend is served from Cloudflare Pages
 * (same origin) so no CORS is required in production; permissive same-origin
 * CORS is only enabled when APP_ORIGIN matches.
 */

import { Hono } from "hono";
import type { AppEnv } from "./types";
import { ApiError } from "./lib/errors";
import { clearSessionCookie } from "./lib/session";
import { applySecurityHeaders, securityMiddleware } from "./middleware/security";
import { getHealth, healthRoutes } from "./routes/health";
import { authRoutes } from "./routes/auth";
import { settingsRoutes } from "./routes/settings";
import { adminRoutes } from "./routes/admin";
import { adminMetadataRoutes } from "./routes/admin-metadata";
import { duplicateRoutes } from "./routes/duplicates";
import { uploadRoutes } from "./routes/uploads";
import { bookRoutes } from "./routes/books";
import { shelfRoutes } from "./routes/shelves";
import { libraryRoutes } from "./routes/libraries";
import { metadataRoutes } from "./routes/metadata";
import { readingContinueRoutes, readingProgressRoutes, readingSessionRoutes } from "./routes/reading";
import { dashboardRoutes } from "./routes/dashboard";
import { statsRoutes } from "./routes/stats";
import {
  annotationItemRoutes,
  bookAnnotationRoutes,
  bookBookmarkRoutes,
  bookmarkItemRoutes,
} from "./routes/annotations";
import { bookTagRoutes, tagRoutes } from "./routes/tags";
import { seriesRoutes } from "./routes/series";
import { authorRoutes } from "./routes/authors";
import { notebookRoutes } from "./routes/notebook";
import { magicShelfRoutes } from "./routes/magic-shelves";
import {
  bookShareRoutes,
  publicShareRoutes,
  shareActionRoutes,
  sharePageRoutes,
} from "./routes/shares";

const app = new Hono<AppEnv>();

app.use("*", securityMiddleware);

app.onError((error, c) => {
  if (error instanceof ApiError) {
    if (error.code === "SESSION_EXPIRED" || error.code === "ACCOUNT_DISABLED") {
      clearSessionCookie(c);
    }
    const body = {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    };
    return applySecurityHeaders(c, c.json(body, error.status));
  }

  console.error(
    JSON.stringify({
      level: "error",
      requestId: c.get("requestId"),
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  return applySecurityHeaders(
    c,
    c.json(
      { error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred." } },
      500,
    ),
  );
});

// Unknown routes (including the intentionally absent /api/auth/register) are 404s.
app.notFound((c) => {
  return applySecurityHeaders(
    c,
    c.json({ error: { code: "NOT_FOUND", message: "Resource not found." } }, 404),
  );
});

app.get("/", getHealth);

app.route("/api/health", healthRoutes);
app.route("/api/auth", authRoutes);
app.route("/api/settings", settingsRoutes);
// Phase 6 — admin metadata manager. Mounted before /api/admin so the admin
// router's `use("*")` middleware cannot shadow the metadata sub-paths.
app.route("/api/admin/metadata", adminMetadataRoutes);
app.route("/api/admin", adminRoutes);
app.route("/api/duplicates", duplicateRoutes);
app.route("/api/uploads", uploadRoutes);
app.route("/api/books", bookRoutes);
app.route("/api/shelves", shelfRoutes);
app.route("/api/libraries", libraryRoutes);

// Slice 2 — metadata, reading state, tags and sharing.
app.route("/api/metadata", metadataRoutes);

app.route("/api/books", readingProgressRoutes);
app.route("/api/reading", readingContinueRoutes);
app.route("/api/reading", readingSessionRoutes);

// Phase 3 — home dashboard and reading statistics.
app.route("/api/dashboard", dashboardRoutes);
app.route("/api/stats", statsRoutes);

app.route("/api/books", bookBookmarkRoutes);
app.route("/api/bookmarks", bookmarkItemRoutes);
app.route("/api/books", bookAnnotationRoutes);
app.route("/api/annotations", annotationItemRoutes);

app.route("/api/tags", tagRoutes);
app.route("/api/books", bookTagRoutes);

// Phase 4 — series browser and authors.
app.route("/api/series", seriesRoutes);
app.route("/api/authors", authorRoutes);

// Phase 5 — unified notebook feed and magic shelves.
app.route("/api/notebook", notebookRoutes);
app.route("/api/magic-shelves", magicShelfRoutes);

app.route("/api/books", bookShareRoutes);
app.route("/api/shares", shareActionRoutes);
app.route("/api/share", publicShareRoutes);

// Public HTML landing page lives at the site root, not under /api.
app.route("/s", sharePageRoutes);

export default app;
