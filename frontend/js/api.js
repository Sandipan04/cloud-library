/**
 * api.js — thin fetch wrapper for the Cloud Library Worker.
 *
 * The API always speaks the same JSON envelope:
 *   success: { data, pagination? }
 *   failure: { error: { code, message, details? } }
 *
 * Sessions are cookie-based (HttpOnly), so every request opts into
 * credentials. Helpers return the full envelope so callers can read
 * `pagination` as well as `data`.
 */

const API_BASE = "/api";

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message || "Request failed.");
    this.name = "ApiError";
    this.status = status;
    this.code = code || "HTTP_ERROR";
    this.details = details;
  }
}

/** Event fired when an authenticated request is rejected with 401. */
export const UNAUTHORIZED_EVENT = "api:unauthorized";

function buildUrl(path, query) {
  const url = new URL(API_BASE + path, window.location.origin);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      if (Array.isArray(value)) {
        if (value.length === 0) continue;
        url.searchParams.set(key, value.join(","));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.pathname + url.search;
}

/**
 * Perform an API request.
 *
 * @param {string} path e.g. "/books" (relative to /api)
 * @param {object} [options]
 * @param {string} [options.method]
 * @param {unknown} [options.body] JSON body
 * @param {object} [options.query] query params
 * @param {boolean} [options.silent401] skip the global unauthorized event
 * @param {AbortSignal} [options.signal]
 * @param {boolean} [options.keepalive] allow the request to outlive the page
 *   (used by the reader's unload-time session flush)
 * @returns {Promise<{data: any, pagination?: any}>}
 */
export async function request(path, options = {}) {
  const {
    method = "GET",
    body,
    query,
    silent401 = false,
    signal,
    headers,
    keepalive = false,
  } = options;

  const init = {
    method,
    credentials: "include",
    headers: {
      Accept: "application/json",
      ...(headers || {}),
    },
    signal,
  };

  // `keepalive` lets a fetch survive a document teardown. Not supported by every
  // browser, but harmless as an init flag where it is.
  if (keepalive) init.keepalive = true;

  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(buildUrl(path, query), init);
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new ApiError(0, "NETWORK_ERROR", "Network request failed. Check your connection.");
  }

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const err = payload?.error || {};
    const apiError = new ApiError(
      response.status,
      err.code,
      err.message || `Request failed (${response.status}).`,
      err.details,
    );
    if (response.status === 401 && !silent401) {
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT, { detail: apiError }));
    }
    throw apiError;
  }

  if (response.status === 204) {
    return { data: null };
  }

  if (payload && typeof payload === "object" && "data" in payload) {
    return payload;
  }

  return { data: payload };
}

export const api = {
  get: (path, options) => request(path, { ...options, method: "GET" }),
  post: (path, body, options) => request(path, { ...options, method: "POST", body }),
  patch: (path, body, options) => request(path, { ...options, method: "PATCH", body }),
  put: (path, body, options) => request(path, { ...options, method: "PUT", body }),
  delete: (path, options) => request(path, { ...options, method: "DELETE" }),
};

/* ---- Domain helpers ----------------------------------------------------- */

export const authApi = {
  me: () => api.get("/auth/me", { silent401: true }),
  login: (email, password) =>
    api.post("/auth/login", { email, password }, { silent401: true }),
  setup: (payload) => api.post("/auth/bootstrap", payload, { silent401: true }),
  logout: () => api.post("/auth/logout", undefined, { silent401: true }),
  sessions: () => api.get("/auth/sessions"),
  revokeSession: (id) => api.delete(`/auth/sessions/${encodeURIComponent(id)}`),
};

export const settingsApi = {
  get: () => api.get("/settings"),
  patch: (patch) => api.patch("/settings", patch),
  changePassword: (currentPassword, newPassword) =>
    api.post("/settings/password", { currentPassword, newPassword }),
};

export const booksApi = {
  /**
   * List books. `libraryId` scopes the query to one library and
   * `includeChildren` folds its sub-libraries into the result.
   */
  list: (query = {}, options = {}) => {
    const params = { ...query };
    if (params.libraryId === undefined || params.libraryId === null || params.libraryId === "") {
      delete params.libraryId;
    }
    if (params.includeChildren === undefined || params.includeChildren === null) {
      delete params.includeChildren;
    } else {
      params.includeChildren = params.includeChildren === true ? "true" : params.includeChildren;
    }
    // Phase 4: series filtering and ordering are optional; drop empties so the
    // Worker keeps its default ordering when they are not supplied.
    if (params.series === undefined || params.series === null || params.series === "") {
      delete params.series;
    }
    if (params.sort === undefined || params.sort === null || params.sort === "") {
      delete params.sort;
    }
    // Phase 5: a magic shelf scopes the query server-side through the compiled
    // filter. Drop it when it is empty so a normal browse is unaffected.
    if (params.magicShelfId === undefined || params.magicShelfId === null || params.magicShelfId === "") {
      delete params.magicShelfId;
    }
    return api.get("/books", { query: params, ...options });
  },
  detail: (id) => api.get(`/books/${encodeURIComponent(id)}`),
  create: (payload) => api.post("/books", payload),
  update: (id, patch) => api.patch(`/books/${encodeURIComponent(id)}`, patch),
  remove: (id) => api.delete(`/books/${encodeURIComponent(id)}`),
  tags: () => api.get("/tags"),
  setTags: (id, tags) => api.put(`/books/${encodeURIComponent(id)}/tags`, { tags }),
  download: (id, disposition = "attachment") =>
    api.get(`/books/${encodeURIComponent(id)}/download`, { query: { disposition } }),
  /** Sign a batch of books for client-side ZIP streaming. */
  manifest: (bookIds, disposition = "attachment") =>
    api.post("/books/download-manifest", { bookIds, disposition }),
};

/** Direct-to-R2 upload intents (presign + abort). */
export const uploadsApi = {
  presign: (payload) => api.post("/uploads/presign", payload),
  cancel: (uploadId) => api.delete(`/uploads/${encodeURIComponent(uploadId)}`),
};

/** Metadata aggregation (Google Books / Open Library / Hardcover). */
export const metadataApi = {
  /** Registered providers with id/label/enabled/allowedCoverHosts. */
  providers: () => api.get("/metadata/providers"),

  /**
   * Resolve the effective provider priority.
   * `libraryId` scopes the lookup to a library override; omitting it returns
   * the global priority from `app_settings`.
   */
  getPriority: (libraryId) =>
    api.get("/metadata/priority", {
      query: libraryId ? { libraryId } : undefined,
    }),

  /**
   * Persist provider priority (admin only).
   * `providerIds: null` clears a library override so it inherits the global order.
   */
  setPriority: ({ providerIds, libraryId = null } = {}) =>
    api.put("/metadata/priority", { providerIds, libraryId }),

  /**
   * Apply a fetched proposal to a book.
   * Body: { bookId, proposal, mode, source?, metadata?, coverUploadId?, forceLockedFields? }
   */
  apply: (payload) => api.post("/metadata/apply", payload),

  isbn: (isbn, { refresh = false, providers, libraryId } = {}) =>
    api.get(`/metadata/isbn/${encodeURIComponent(isbn)}`, {
      query: {
        refresh: refresh ? "true" : undefined,
        providers,
        libraryId,
      },
    }),

  /** Free-text/field search. `providers` (string[] or CSV) and `libraryId` are optional. */
  search: (query = {}) => api.get("/metadata/search", { query }),

  /** Same-origin, SSRF-safe proxy for provider cover images. */
  coverUrl: (src) => `/api/metadata/cover?src=${encodeURIComponent(src)}`,
};

/** Time-limited share links. */
export const sharesApi = {
  list: (bookId) => api.get(`/books/${encodeURIComponent(bookId)}/shares`),
  create: (bookId, payload) => api.post(`/books/${encodeURIComponent(bookId)}/share`, payload),
  revoke: (shareId) => api.delete(`/shares/${encodeURIComponent(shareId)}`),
  email: (shareId, payload) =>
    api.post(`/shares/${encodeURIComponent(shareId)}/email`, payload),
};

/** Libraries: one level of optional sub-libraries under a top-level library. */
export const librariesApi = {
  list: () => api.get("/libraries"),
  create: (payload) => api.post("/libraries", payload),
  update: (id, patch) => api.patch(`/libraries/${encodeURIComponent(id)}`, patch),
  remove: (id) => api.delete(`/libraries/${encodeURIComponent(id)}`),
};

export const shelvesApi = {
  list: () => api.get("/shelves"),
  create: (payload) => api.post("/shelves", payload),
  update: (id, patch) => api.patch(`/shelves/${encodeURIComponent(id)}`, patch),
  remove: (id) => api.delete(`/shelves/${encodeURIComponent(id)}`),
  books: (id, query) => api.get(`/shelves/${encodeURIComponent(id)}/books`, { query }),
  addBooks: (id, bookIds) => api.post(`/shelves/${encodeURIComponent(id)}/books`, { bookIds }),
  removeBook: (id, bookId) =>
    api.delete(`/shelves/${encodeURIComponent(id)}/books/${encodeURIComponent(bookId)}`),
};

/* ---- Phase 5: notebook and magic shelves -------------------------------- */

/**
 * Unified highlights / notes / bookmarks feed.
 *
 * Cursor-paginated: the server returns `{ data, meta: { nextCursor } }`. Query
 * params are all optional: `q`, `type` (`highlight|note|bookmark`), `bookId`,
 * `limit` (≤100) and `cursor`.
 */
export const notebookApi = {
  list: (params = {}, options = {}) => api.get("/notebook", { query: params, ...options }),
};

/**
 * Saved boolean book filters evaluated server-side.
 * `filter` has the shape `{ match: "all"|"any", rules: [{ field, op, value }] }`.
 */
export const magicShelvesApi = {
  list: (options) => api.get("/magic-shelves", options),
  create: (payload) => api.post("/magic-shelves", payload),
  update: (id, patch) => api.patch(`/magic-shelves/${encodeURIComponent(id)}`, patch),
  remove: (id) => api.delete(`/magic-shelves/${encodeURIComponent(id)}`),
  preview: (filter, options) => api.post("/magic-shelves/preview", { filter }, options),
  books: (id, query) => api.get(`/magic-shelves/${encodeURIComponent(id)}/books`, { query }),
};

/* ---- Phase 3: dashboard, stats, reading sessions ------------------------ */

/** Home dashboard payload (scrollers, libraries, snapshot stats, layout). */
export const dashboardApi = {
  get: (options) => api.get("/dashboard", options),
};

/** Aggregated reading statistics for the Stats page. */
export const statsApi = {
  /**
   * @param {object} [options]
   * @param {"7d"|"30d"|"90d"|"1y"|"all"} [options.range]
   * @param {number} [options.tzOffset] minutes, as returned by
   *   `new Date().getTimezoneOffset()` (e.g. -330 for IST)
   */
  get: ({ range, tzOffset, signal } = {}) =>
    api.get("/stats", { query: { range, tzOffset }, signal }),
};

/** Reading-session batching used by the reader's session tracker. */
export const readingApi = {
  /**
   * Record a batch of finished sessions (max 20 per call).
   * @param {Array<{bookId:string, startedAt:number, endedAt:number, durationMs:number, pagesRead?:number}>} sessions
   * @param {object} [options] forwarded to `request` (e.g. `{ keepalive: true }`)
   */
  recordSessions: (sessions, options) =>
    api.post("/reading/sessions", { sessions }, options),
};

/* ---- Phase 4: series and authors --------------------------------------- */

/** Grouped series summaries used by the `#/series` views. */
export const seriesApi = {
  list: (options) => api.get("/series", options),
};

/** Author overlays (bio, photo, links) plus their books. */
export const authorsApi = {
  list: (options) => api.get("/authors", options),
  get: (idOrKey, options) =>
    api.get(`/authors/${encodeURIComponent(idOrKey)}`, options),
  update: (idOrKey, payload) =>
    api.patch(`/authors/${encodeURIComponent(idOrKey)}`, payload),
};

export const adminApi = {
  users: (query) => api.get("/admin/users", { query }),
  createUser: (payload) => api.post("/admin/users", payload),
  updateUser: (id, patch) => api.patch(`/admin/users/${encodeURIComponent(id)}`, patch),
  resetPassword: (id, payload) =>
    api.post(`/admin/users/${encodeURIComponent(id)}/reset-password`, payload),
  deleteUser: (id) => api.delete(`/admin/users/${encodeURIComponent(id)}`),
  getSettings: () => api.get("/admin/settings"),
  updateSettings: (patch) => api.patch("/admin/settings", patch),
  stats: () => api.get("/admin/stats"),
};

/* ---- Phase 6: metadata manager and duplicate detection ------------------ */

/**
 * Bulk maintenance of Authors / Tags / Series / Publishers across the library.
 * `type` is one of `author`, `tag`, `series` or `publisher`; every mutation
 * resolves with `{ data: { updated } }` where `updated` is the number of books
 * whose rows changed.
 */
export const adminMetadataApi = {
  /** Distinct values with their book counts: `{ data: [{ name, count }] }`. */
  facets: (type) => api.get("/admin/metadata/facets", { query: { type } }),

  /** Rename a single value everywhere it appears. */
  rename: ({ type, from, to }) => api.post("/admin/metadata/rename", { type, from, to }),

  /** Fold several source values into one target value. */
  merge: ({ type, sources, target }) =>
    api.post("/admin/metadata/merge", { type, sources, target }),

  /**
   * Remove a value from every book. `mode: "strip"` drops it entirely;
   * `mode: "reassign"` moves affected books onto `target` first.
   */
  remove: ({ type, name, mode, target }) =>
    api.post("/admin/metadata/delete", {
      type,
      name,
      mode,
      ...(mode === "reassign" ? { target } : {}),
    }),
};

/** Duplicate scanning, group merging and per-user dismissal. */
export const duplicatesApi = {
  /** Scan for duplicate groups in `strict` | `balanced` | `aggressive` mode. */
  scan: (mode) => api.get("/duplicates", { query: { mode } }),

  /**
   * Merge a group into `keepId`. `deleteFiles` also removes the source files
   * from R2, but only when explicitly set to true.
   */
  merge: ({ keepId, mergeIds, deleteFiles = false }) =>
    api.post("/duplicates/merge", { keepId, mergeIds, deleteFiles }),

  /** Hide a duplicate group for the current user (204 No Content). */
  dismiss: (groupKey) => api.post("/duplicates/dismiss", { groupKey }),
};
