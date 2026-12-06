/**
 * Metadata center API.
 *
 *   GET  /api/metadata/providers      — registered providers + enabled state
 *   GET  /api/metadata/priority       — effective provider order for a library
 *   PUT  /api/metadata/priority       — set global or per-library provider order
 *   POST /api/metadata/apply          — apply a metadata proposal to a book
 *   GET  /api/metadata/isbn/:isbn     — cached ISBN lookup across providers
 *   GET  /api/metadata/search         — cached free-text / title+author search
 *   GET  /api/metadata/cover?src=…     — SSRF-safe provider cover proxy
 *
 * Every route requires an authenticated session; the priority update and
 * provider listing admin controls additionally require the admin role.
 * Aggregated responses are cached in D1 `metadata_cache` (24 h ISBN, 6 h search).
 */

import { Hono } from "hono";
import { z } from "zod";
import type {
  AppEnv,
  BookRow,
  MetadataCandidateDto,
  MetadataProviderState,
  MetadataProviderStatus,
  MetadataProviderStatusMap,
  NormalizedMetadataDto,
} from "../types";
import {
  cleanupObjects,
  failMismatch,
  getBookDetail,
  loadUploadIntent,
  parseBookAuthors,
  parseBookMetadata,
  requireBookRow,
} from "../lib/books";
import { sha256Hex } from "../lib/crypto";
import { ApiError, validationError } from "../lib/errors";
import { requireLibrary } from "../lib/libraries";
import {
  parseLockedFields,
  sanitizeLockedFields,
} from "../lib/metadata/fields";
import {
  PROVIDER_REGISTRY,
  aggregateMetadataByIds,
  getAllowedCoverHosts,
  isProviderEnabled,
  normalizeProviderIds,
  resolveMetadataPriority,
  sanitizeTags,
  type MetadataQuery,
} from "../lib/providers";
import { loadAdminSettings } from "../lib/settings";
import {
  normalizeIsbn,
  readJson,
  readQuery,
  uuidSchema,
} from "../lib/validation";
import { requireAdmin, requireAuth, resolveSession } from "../middleware/auth";

const ISBN_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/** 5 MiB cap for the cover proxy, matching the SPEC. */
const COVER_PROXY_MAX_BYTES = 5 * 1024 * 1024;

/** Allowlist assembled from every provider's `allowedCoverHosts`. */
const ALLOWED_COVER_HOSTS = getAllowedCoverHosts();

/**
 * Match a hostname against an allowlist of exact hosts and `*.suffix` wildcards.
 * Wildcards match subdomains and the apex (e.g. `*.example.com` → example.com).
 */
function isAllowedCoverHost(
  hostname: string,
  patterns: readonly string[],
): boolean {
  const host = hostname.toLowerCase();
  return patterns.some((pattern) => {
    const candidate = pattern.toLowerCase();
    if (candidate.startsWith("*.")) {
      const apex = candidate.slice(2);
      return host === apex || host.endsWith(`.${apex}`);
    }
    return host === candidate;
  });
}

const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Collapse `""`/`null` query values to `undefined` so optional fields stay optional. */
const emptyToUndefined = (value: unknown): unknown =>
  value === "" || value === null ? undefined : value;

/** Shared query fields for lookups that honour provider priority. */
const providerSelectionQuery = {
  providers: z.preprocess(emptyToUndefined, z.string().trim().max(500).optional()),
  libraryId: z.preprocess(
    emptyToUndefined,
    z.string().uuid("libraryId must be a valid UUID.").optional(),
  ),
};

const refreshQuerySchema = z.object({
  refresh: z.enum(["true", "false", "1", "0"]).optional(),
  ...providerSelectionQuery,
});

/** Optional search text: blank/whitespace-only values collapse to `undefined`. */
const searchTextField = z
  .string()
  .trim()
  .max(200)
  .optional()
  .transform((value) => (value ? value : undefined));

/** ISBN search: strip hyphens/spaces before validating the resulting length. */
const searchIsbnField = z
  .string()
  .optional()
  .transform((value) => {
    if (!value) return undefined;
    const cleaned = value.replace(/[\s-]/g, "");
    return cleaned.length ? cleaned : undefined;
  })
  .pipe(z.string().max(32).optional());

/** Clamp `limit` into a sane range instead of rejecting out-of-range values. */
const searchLimitField = z.preprocess((value) => {
  if (value === undefined || value === null || value === "") return undefined;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return undefined;
  return Math.min(Math.max(Math.trunc(numeric), 1), 30);
}, z.number().int().min(1).max(30).optional());

const metadataSearchSchema = z.object({
  q: searchTextField,
  title: searchTextField,
  author: searchTextField,
  isbn: searchIsbnField,
  limit: searchLimitField,
  refresh: z.enum(["true", "false", "1", "0"]).optional(),
  ...providerSelectionQuery,
});

const priorityQuerySchema = z.object({
  libraryId: z.string().uuid("libraryId must be a valid UUID.").optional(),
});

const priorityUpdateSchema = z
  .object({
    providerIds: z
      .array(z.string().trim().min(1).max(50))
      .max(25)
      .nullable(),
    libraryId: z.string().uuid("libraryId must be a valid UUID.").nullable().optional(),
  })
  .strict();

/** Lenient ISBN for proposals: "" and null collapse to null, invalid is kept. */
const proposalIsbnSchema = z
  .string()
  .trim()
  .nullable()
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined;
    if (value === null || value === "") return null;
    return normalizeIsbn(value) ?? value;
  });

/** Coerce numeric strings to numbers; blank values collapse to null. */
function numberFromInput(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return value;
}

/** Proposal fields shared by the metadata-center UI. Unknown keys are stripped. */
const proposalSchema = z.object({
  title: z.string().trim().max(500).optional(),
  subtitle: z.string().trim().max(500).nullable().optional(),
  authors: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  isbn: proposalIsbnSchema,
  publisher: z.string().trim().max(300).nullable().optional(),
  description: z.string().trim().max(50_000).nullable().optional(),
  publishedDate: z.string().trim().max(32).nullable().optional(),
  language: z.string().trim().max(35).nullable().optional(),
  pageCount: z.preprocess(
    numberFromInput,
    z.number().int().min(0).nullable().optional(),
  ),
  series: z.string().trim().max(300).nullable().optional(),
  seriesIndex: z.preprocess(numberFromInput, z.number().nullable().optional()),
});

const applySchema = z
  .object({
    bookId: uuidSchema,
    proposal: proposalSchema,
    mode: z.enum(["missing_only", "all", "when_provided"]),
    source: z
      .object({
        provider: z.enum(["google_books", "open_library", "hardcover", "manual"]),
        id: z.string().trim().max(200).nullable().optional(),
      })
      .strict()
      .optional(),
    metadata: z.record(z.unknown()).optional(),
    coverUploadId: uuidSchema.nullable().optional(),
    forceLockedFields: z
      .array(z.string().trim().min(1).max(50))
      .max(25)
      .optional(),
  })
  .strict();

interface CachePayload {
  merged?: NormalizedMetadataDto | null;
  results: MetadataCandidateDto[];
  providers: MetadataProviderStatusMap;
}

export const metadataRoutes = new Hono<AppEnv>();

metadataRoutes.use("*", resolveSession, requireAuth);

/* ------------------------------------------------------------------------- */
/* Provider priority helpers                                                 */
/* ------------------------------------------------------------------------- */

/** Parse a `providers=a,b,c` CSV query value into a list of ids. */
function parseProvidersCsv(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const ids = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return ids.length > 0 ? ids : undefined;
}

/**
 * Resolve the effective provider order and shape it for the priority endpoints.
 * `explicit` never occurs here because these endpoints pass no `providers=`.
 */
async function prioritySnapshot(
  env: AppEnv["Bindings"],
  libraryId?: string | null,
): Promise<{
  providerIds: string[];
  source: "library" | "global" | "default";
  globalProviderIds: string[];
}> {
  const resolved = await resolveMetadataPriority(env, {
    libraryId: libraryId ?? undefined,
  });
  return {
    providerIds: resolved.providerIds,
    source: resolved.source === "explicit" ? "default" : resolved.source,
    globalProviderIds: resolved.globalProviderIds,
  };
}

/* ------------------------------------------------------------------------- */
/* Providers and priority                                                    */
/* ------------------------------------------------------------------------- */

metadataRoutes.get("/providers", async (c) => {
  const { metadataProviders: toggles } = await loadAdminSettings(c.env);
  const data = Object.values(PROVIDER_REGISTRY).map((provider) => ({
    id: provider.id,
    label: provider.label,
    enabled: isProviderEnabled(c.env, provider.id, toggles),
    allowedCoverHosts: [...provider.allowedCoverHosts],
  }));
  return c.json({ data }, 200);
});

metadataRoutes.get("/priority", async (c) => {
  const query = readQuery<z.infer<typeof priorityQuerySchema>>(c, priorityQuerySchema);
  if (query.libraryId) await requireLibrary(c.env, query.libraryId);
  const data = await prioritySnapshot(c.env, query.libraryId ?? null);
  return c.json({ data }, 200);
});

metadataRoutes.put("/priority", requireAdmin, async (c) => {
  const body = await readJson<z.infer<typeof priorityUpdateSchema>>(
    c,
    priorityUpdateSchema,
  );
  const user = c.get("user");
  const now = Date.now();
  const libraryId = body.libraryId ?? null;

  if (libraryId === null) {
    // Global default: upsert the ordered id list, or remove the override.
    if (body.providerIds === null) {
      await c.env.DB.prepare("DELETE FROM app_settings WHERE key = ?")
        .bind("metadata.provider_priority")
        .run();
    } else {
      const ordered = normalizeProviderIds(body.providerIds);
      await c.env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_by, updated_at)
         VALUES ('metadata.provider_priority', ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
        .bind(JSON.stringify(ordered), user.id, now)
        .run();
    }
  } else {
    await requireLibrary(c.env, libraryId);
    const stored =
      body.providerIds === null
        ? null
        : JSON.stringify(normalizeProviderIds(body.providerIds));
    await c.env.DB.prepare(
      "UPDATE libraries SET provider_priority = ?, updated_at = ? WHERE id = ?",
    )
      .bind(stored, now, libraryId)
      .run();
  }

  const data = await prioritySnapshot(c.env, libraryId);
  return c.json({ data }, 200);
});

/* ------------------------------------------------------------------------- */
/* Cache helpers                                                             */
/* ------------------------------------------------------------------------- */

function isRefresh(value: string | undefined): boolean {
  return value === "true" || value === "1";
}

/* ------------------------------------------------------------------------- */
/* Provider status helpers                                                   */
/* ------------------------------------------------------------------------- */

/** Map a raw provider status onto the coarse lifecycle state shown in the UI. */
function providerState(status: MetadataProviderStatus): MetadataProviderState {
  if (status.ok) return "ok";
  if (status.error === "timeout") return "timeout";
  if (status.error === "not_configured") return "not_configured";
  if (status.error === "disabled") return "disabled";
  return "error";
}

/** Convert the aggregation's status array into a keyed, labelled map. */
function toStatusMap(
  statuses: readonly MetadataProviderStatus[],
): MetadataProviderStatusMap {
  const map: MetadataProviderStatusMap = {};
  for (const status of statuses) {
    const id = String(status.provider);
    const entry: MetadataProviderStatusMap[string] = {
      label: PROVIDER_REGISTRY[id]?.label ?? id,
      status: providerState(status),
      count: status.count,
    };
    if (status.error) entry.error = status.error;
    map[id] = entry;
  }
  return map;
}

/**
 * Normalize a cached `providers` value. Older cache rows stored an array; new
 * rows store the keyed map. Both are accepted so the cache survives a deploy.
 */
function normalizeStatusMap(value: unknown): MetadataProviderStatusMap {
  if (Array.isArray(value)) return toStatusMap(value as MetadataProviderStatus[]);
  if (value && typeof value === "object") return value as MetadataProviderStatusMap;
  return {};
}

/** Backfill candidate-only fields on results cached before they existed. */
function decorateResult(result: NormalizedMetadataDto): MetadataCandidateDto {
  return {
    ...result,
    providerLabel: PROVIDER_REGISTRY[result.provider]?.label ?? result.provider,
    externalId: result.providerId ?? null,
    tags: sanitizeTags(result.categories ?? []),
  };
}

async function readCache(
  env: AppEnv["Bindings"],
  key: string,
): Promise<CachePayload | null> {
  const row = await env.DB.prepare(
    "SELECT payload, expires_at FROM metadata_cache WHERE cache_key = ?",
  )
    .bind(key)
    .first<{ payload: string; expires_at: number }>();

  if (!row || row.expires_at <= Date.now()) return null;
  try {
    const parsed = JSON.parse(row.payload) as Partial<CachePayload>;
    if (!Array.isArray(parsed.results)) {
      return null;
    }
    return {
      merged: parsed.merged ?? null,
      results: parsed.results.map(decorateResult),
      providers: normalizeStatusMap(parsed.providers),
    };
  } catch {
    return null;
  }
}

async function writeCache(
  env: AppEnv["Bindings"],
  key: string,
  payload: CachePayload,
  ttlMs: number,
): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO metadata_cache (cache_key, provider, payload, expires_at, created_at)
     VALUES (?, 'merged', ?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET
       payload = excluded.payload,
       expires_at = excluded.expires_at,
       created_at = excluded.created_at`,
  )
    .bind(key, JSON.stringify(payload), now + ttlMs, now)
    .run();
}

async function searchCacheKey(
  providerIds: readonly string[],
  query: MetadataQuery,
): Promise<string> {
  const digest = await sha256Hex(
    JSON.stringify({
      q: query.q ?? null,
      title: query.title ?? null,
      author: query.author ?? null,
      isbn: query.isbn ?? null,
      limit: query.limit,
    }),
  );
  return `search:${providerIds.join(",")}:${digest}`;
}

/* ------------------------------------------------------------------------- */
/* ISBN lookup                                                               */
/* ------------------------------------------------------------------------- */

metadataRoutes.get("/isbn/:isbn", async (c) => {
  const isbn = normalizeIsbn(c.req.param("isbn"));
  if (!isbn) {
    throw new ApiError(400, "INVALID_ISBN", "A valid ISBN-10 or ISBN-13 is required.");
  }

  const query = readQuery<z.infer<typeof refreshQuerySchema>>(c, refreshQuerySchema);
  const refresh = isRefresh(query.refresh);

  if (query.libraryId) await requireLibrary(c.env, query.libraryId);
  const resolved = await resolveMetadataPriority(c.env, {
    providers: parseProvidersCsv(query.providers),
    libraryId: query.libraryId,
  });
  const ids = resolved.providerIds;
  const key = `isbn:${ids.join(",")}:${isbn}`;

  if (!refresh) {
    const cached = await readCache(c.env, key);
    if (cached) {
      return c.json(
        {
          data: {
            isbn,
            merged: cached.merged ?? null,
            results: cached.results,
            providers: cached.providers,
            cached: true,
          },
        },
        200,
      );
    }
  }

  const outcome = await aggregateMetadataByIds(c.env, ids, { isbn, limit: 5 }, ids);
  if (!outcome.anyOk) {
    throw new ApiError(
      502,
      "METADATA_UNAVAILABLE",
      "Metadata providers are currently unavailable.",
    );
  }

  const payload: CachePayload = {
    merged: outcome.merged,
    results: outcome.results,
    providers: toStatusMap(outcome.providers),
  };
  await writeCache(c.env, key, payload, ISBN_CACHE_TTL_MS);

  return c.json(
    {
      data: {
        isbn,
        merged: payload.merged ?? null,
        results: payload.results,
        providers: payload.providers,
        cached: false,
      },
    },
    200,
  );
});

/* ------------------------------------------------------------------------- */
/* Search                                                                    */
/* ------------------------------------------------------------------------- */

metadataRoutes.get("/search", async (c) => {
  const input = readQuery<z.infer<typeof metadataSearchSchema>>(
    c,
    metadataSearchSchema,
  );

  const isbn = input.isbn ? normalizeIsbn(input.isbn) : null;

  // Only treat a bad ISBN as an error when it's the sole search input; when
  // other fields are present we simply ignore the malformed ISBN.
  if (input.isbn && !isbn && !input.q && !input.title && !input.author) {
    throw new ApiError(400, "INVALID_ISBN", "A valid ISBN-10 or ISBN-13 is required.");
  }

  if (!input.q && !input.title && !input.author && !isbn) {
    throw validationError([
      {
        field: "q",
        message: "Provide at least one of q, title, author, or isbn.",
      },
    ]);
  }

  const metadataQuery: MetadataQuery = {
    q: input.q ?? null,
    title: input.title ?? null,
    author: input.author ?? null,
    isbn,
    limit: input.limit ?? 10,
  };

  if (input.libraryId) await requireLibrary(c.env, input.libraryId);
  const resolved = await resolveMetadataPriority(c.env, {
    providers: parseProvidersCsv(input.providers),
    libraryId: input.libraryId,
  });
  const ids = resolved.providerIds;
  const key = await searchCacheKey(ids, metadataQuery);
  const refresh = isRefresh(input.refresh);

  const respond = (payload: CachePayload, cached: boolean) =>
    c.json(
      {
        data: {
          query: {
            q: metadataQuery.q ?? null,
            title: metadataQuery.title ?? null,
            author: metadataQuery.author ?? null,
            isbn: metadataQuery.isbn ?? null,
          },
          results: payload.results,
          providers: payload.providers,
          cached,
        },
      },
      200,
    );

  if (!refresh) {
    const cached = await readCache(c.env, key);
    if (cached) return respond(cached, true);
  }

  const outcome = await aggregateMetadataByIds(c.env, ids, metadataQuery, ids, {
    dedupe: false,
  });
  if (!outcome.anyOk) {
    throw new ApiError(
      502,
      "METADATA_UNAVAILABLE",
      "Metadata providers are currently unavailable.",
    );
  }

  const payload: CachePayload = {
    results: outcome.results,
    providers: toStatusMap(outcome.providers),
  };
  await writeCache(c.env, key, payload, SEARCH_CACHE_TTL_MS);

  return respond(payload, false);
});

/* ------------------------------------------------------------------------- */
/* Apply proposal                                                            */
/* ------------------------------------------------------------------------- */

/** Column mapping for a single proposal field. */
interface ApplyFieldSpec {
  field: string;
  column: string;
  /** Required columns reject empty proposal values even in "all" mode. */
  required?: boolean;
  current: (row: BookRow) => unknown;
  toColumn: (value: unknown) => string | number | null;
}

/** Optional text columns collapse whitespace-only values to NULL. */
function optionalTextColumn(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.trim() === "" ? null : text;
}

const APPLY_FIELDS: readonly ApplyFieldSpec[] = [
  {
    field: "title",
    column: "title",
    required: true,
    current: (row) => row.title,
    toColumn: (value) => String(value),
  },
  {
    field: "subtitle",
    column: "subtitle",
    current: (row) => row.subtitle,
    toColumn: optionalTextColumn,
  },
  {
    field: "authors",
    column: "authors",
    current: (row) => parseBookAuthors(row.authors),
    toColumn: (value) => JSON.stringify(Array.isArray(value) ? value : []),
  },
  {
    field: "isbn",
    column: "isbn",
    current: (row) => row.isbn,
    toColumn: optionalTextColumn,
  },
  {
    field: "publisher",
    column: "publisher",
    current: (row) => row.publisher,
    toColumn: optionalTextColumn,
  },
  {
    field: "description",
    column: "description",
    current: (row) => row.description,
    toColumn: optionalTextColumn,
  },
  {
    field: "publishedDate",
    column: "published_date",
    current: (row) => row.published_date,
    toColumn: optionalTextColumn,
  },
  {
    field: "language",
    column: "language",
    current: (row) => row.language,
    toColumn: optionalTextColumn,
  },
  {
    field: "pageCount",
    column: "page_count",
    current: (row) => row.page_count,
    toColumn: (value) => (value === null || value === undefined ? null : Number(value)),
  },
  {
    field: "series",
    column: "series",
    current: (row) => row.series,
    toColumn: optionalTextColumn,
  },
  {
    field: "seriesIndex",
    column: "series_index",
    current: (row) => row.series_index,
    toColumn: (value) => (value === null || value === undefined ? null : Number(value)),
  },
];

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

metadataRoutes.post("/apply", async (c) => {
  const user = c.get("user");
  const body = await readJson<z.infer<typeof applySchema>>(c, applySchema);
  const book = await requireBookRow(c.env, body.bookId);

  const proposal = body.proposal as Record<string, unknown>;
  const canManageCover = book.uploaded_by === user.id || user.role === "admin";

  const locked = new Set(parseLockedFields(book.locked_fields));
  const forced = new Set(sanitizeLockedFields(body.forceLockedFields ?? []));
  const isLocked = (field: string) => locked.has(field) && !forced.has(field);

  const updates: string[] = [];
  const params: Array<string | number | null> = [];
  const statements: D1PreparedStatement[] = [];
  const now = Date.now();

  for (const spec of APPLY_FIELDS) {
    const value = proposal[spec.field];
    if (value === undefined) continue;
    if (isLocked(spec.field)) continue;

    const current = spec.current(book);
    const proposalEmpty = isEmptyValue(value);
    const currentEmpty = isEmptyValue(current);

    let apply = false;
    if (body.mode === "missing_only") {
      apply = currentEmpty && !proposalEmpty;
    } else if (body.mode === "when_provided") {
      apply = !proposalEmpty;
    } else {
      apply = !(spec.required && proposalEmpty);
    }
    if (!apply) continue;

    updates.push(`${spec.column} = ?`);
    params.push(spec.toColumn(value));
  }

  let oldCoverKey: string | null = null;

  if (body.coverUploadId !== undefined) {
    if (!isLocked("cover")) {
      if (body.coverUploadId === null) {
        // Clearing a cover is destructive; only on explicit "all" overwrites.
        if (body.mode === "all" && canManageCover) {
          oldCoverKey = book.cover_r2_key;
          updates.push(
            "cover_r2_key = NULL",
            "cover_content_type = NULL",
            "cover_size = NULL",
          );
        }
      } else {
        if (!canManageCover) {
          throw new ApiError(
            403,
            "FORBIDDEN",
            "Only the uploader or an admin can change the cover.",
          );
        }
        const intent = await loadUploadIntent(
          c.env,
          body.coverUploadId,
          user.id,
          "cover",
          "coverUploadId",
        );
        if (intent.book_id !== book.id) {
          await failMismatch(c.env, [intent.r2_key]);
        }
        const head = await c.env.BUCKET.head(intent.r2_key);
        if (!head || head.size !== intent.expected_size) {
          await failMismatch(c.env, [intent.r2_key]);
        }
        if (book.cover_r2_key && book.cover_r2_key !== intent.r2_key) {
          oldCoverKey = book.cover_r2_key;
        }
        updates.push("cover_r2_key = ?", "cover_content_type = ?", "cover_size = ?");
        params.push(intent.r2_key, intent.content_type, head!.size);
        statements.push(
          c.env.DB.prepare(
            "UPDATE upload_intents SET status = 'committed', committed_at = ? WHERE id = ?",
          ).bind(now, intent.id),
        );
      }
    }
  }

  if (body.source !== undefined) {
    updates.push("source_provider = ?", "source_id = ?");
    params.push(body.source.provider, body.source.id ?? null);
  }

  if (body.metadata !== undefined) {
    const merged = { ...parseBookMetadata(book.metadata), ...body.metadata };
    updates.push("metadata = ?");
    params.push(JSON.stringify(merged));
  }

  if (updates.length > 0) {
    updates.push("updated_at = ?");
    params.push(now);
    statements.unshift(
      c.env.DB.prepare(`UPDATE books SET ${updates.join(", ")} WHERE id = ?`).bind(
        ...params,
        book.id,
      ),
    );
  }

  if (statements.length > 0) {
    await c.env.DB.batch(statements);
  }

  if (oldCoverKey) {
    await cleanupObjects(c.env, [oldCoverKey]);
  }

  const detail = await getBookDetail(c.env, user.id, book.id);
  return c.json({ data: detail }, 200);
});

/* ------------------------------------------------------------------------- */
/* Cover proxy                                                               */
/* ------------------------------------------------------------------------- */

async function fetchAllowedCover(start: URL): Promise<Response> {
  let current = start;

  for (let hop = 0; hop < 4; hop += 1) {
    if (
      current.protocol !== "https:" ||
      !isAllowedCoverHost(current.hostname, ALLOWED_COVER_HOSTS)
    ) {
      throw new ApiError(400, "INVALID_COVER_URL", "Cover URL is not allowed.");
    }

    let response: Response;
    try {
      response = await fetch(current.toString(), {
        redirect: "manual",
        headers: {
          "User-Agent": "CloudLibrary/1.0 (metadata cover proxy)",
          Accept: "image/*",
        },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      throw new ApiError(
        502,
        "COVER_FETCH_FAILED",
        "Could not fetch the cover image.",
      );
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      if (!location) {
        throw new ApiError(
          502,
          "COVER_FETCH_FAILED",
          "The cover provider returned an invalid redirect.",
        );
      }
      // Validate *every* redirect target (not just the first URL) so a provider
      // cannot bounce us onto a host outside the allowlist. Cross-host
      // redirects within the allowlist (e.g. Open Library → Internet Archive)
      // are permitted.
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new ApiError(
          400,
          "INVALID_COVER_URL",
          "Cover redirect target is not a valid URL.",
        );
      }
      if (
        next.protocol !== "https:" ||
        !isAllowedCoverHost(next.hostname, ALLOWED_COVER_HOSTS)
      ) {
        throw new ApiError(
          400,
          "INVALID_COVER_URL",
          "Cover redirects to a disallowed host.",
        );
      }
      current = next;
      continue;
    }

    if (!response.ok) {
      throw new ApiError(
        502,
        "COVER_FETCH_FAILED",
        "Could not fetch the cover image.",
      );
    }

    const contentType = (response.headers.get("content-type") ?? "")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
      throw new ApiError(
        502,
        "COVER_FETCH_FAILED",
        "The cover response was not a supported image.",
      );
    }

    const declaredLength = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declaredLength) && declaredLength > COVER_PROXY_MAX_BYTES) {
      throw new ApiError(413, "COVER_TOO_LARGE", "The cover image is too large.");
    }

    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > COVER_PROXY_MAX_BYTES) {
      throw new ApiError(413, "COVER_TOO_LARGE", "The cover image is too large.");
    }

    return new Response(buffer, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(buffer.byteLength),
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  throw new ApiError(
    502,
    "COVER_FETCH_FAILED",
    "The cover provider redirected too many times.",
  );
}

metadataRoutes.get("/cover", async (c) => {
  const src = c.req.query("src") || c.req.query("url");
  if (!src) {
    throw new ApiError(400, "INVALID_COVER_URL", "A cover URL is required.");
  }

  let parsed: URL;
  try {
    parsed = new URL(src);
  } catch {
    throw new ApiError(400, "INVALID_COVER_URL", "Cover URL is not allowed.");
  }

  if (
    parsed.protocol !== "https:" ||
    !isAllowedCoverHost(parsed.hostname, ALLOWED_COVER_HOSTS)
  ) {
    throw new ApiError(400, "INVALID_COVER_URL", "Cover URL is not allowed.");
  }

  return fetchAllowedCover(parsed);
});
