/**
 * sync.js — reading-progress synchronisation for the Okular reader (SPEC §8.4).
 *
 * Responsibilities:
 *   - capture the latest location and debounce writes (1200 ms, max 10 s);
 *   - coalesce in-flight requests so at most one PATCH is ever in flight;
 *   - resolve `409 PROGRESS_CONFLICT` by adopting the server state unless a
 *     newer local edit is already queued;
 *   - queue the newest payload in localStorage (mirrored to IndexedDB) while
 *     offline and retry with exponential backoff;
 *   - flush with `keepalive: true` when the tab is hidden or unloaded;
 *   - broadcast saved progress to other tabs via BroadcastChannel.
 *
 * The reader is the source of truth while open; D1 is the durable store.
 */

import { api } from "../api.js";

const DEBOUNCE_MS = 1200;
const MAX_WAIT_MS = 10_000;
const BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];
const CONFLICT_CODE = "PROGRESS_CONFLICT";
const CHANNEL_NAME = "cloud-library-reader";

const IDB_NAME = "cloud-library-reader";
const IDB_VERSION = 1;
const IDB_STORE = "progress";

/* ------------------------------------------------------------------------- */
/* Small helpers                                                             */
/* ------------------------------------------------------------------------- */

function clampPercentage(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(Math.min(100, Math.max(0, number)) * 100) / 100;
}

function isPayload(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof value.location === "string" &&
      value.location.length > 0 &&
      Number.isFinite(value.clientUpdatedAt),
  );
}

function newestPayload(a, b) {
  if (!isPayload(a)) return isPayload(b) ? b : null;
  if (!isPayload(b)) return a;
  return b.clientUpdatedAt > a.clientUpdatedAt ? b : a;
}

function toLocation(progress, source) {
  if (!progress || progress.location == null) return null;
  return {
    location: String(progress.location),
    locationType: progress.locationType === "cfi" ? "cfi" : "page",
    page: Number.isFinite(progress.page) ? progress.page : null,
    percentage: clampPercentage(progress.percentage),
    source,
  };
}

/* ------------------------------------------------------------------------- */
/* IndexedDB (best effort — localStorage stays authoritative)                 */
/* ------------------------------------------------------------------------- */

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const request = indexedDB.open(IDB_NAME, IDB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function idbPut(key, value) {
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function idbGet(key) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const request = tx.objectStore(IDB_STORE).get(key);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

async function idbDelete(key) {
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/* ------------------------------------------------------------------------- */
/* ProgressSync                                                              */
/* ------------------------------------------------------------------------- */

export class ProgressSync {
  /**
   * @param {object} options
   * @param {string} options.bookId
   * @param {string} [options.device]
   * @param {(state:"idle"|"saving"|"saved"|"offline")=>void} [options.onStatus]
   * @param {(progress:object)=>void} [options.onAdopt]
   * @param {(progress:object)=>void} [options.onRemote]
   */
  constructor({ bookId, device = "web", onStatus, onAdopt, onRemote } = {}) {
    this.bookId = bookId;
    this.device = device || "web";
    this.onStatus = typeof onStatus === "function" ? onStatus : () => {};
    this.onAdopt = typeof onAdopt === "function" ? onAdopt : null;
    this.onRemote = typeof onRemote === "function" ? onRemote : null;

    this.latest = null;
    this.lastServer = null;
    this.inFlight = false;
    this.destroyed = false;
    this.backoff = 0;
    this._status = "idle";

    this.debounceTimer = 0;
    this.maxTimer = 0;
    this.retryTimer = 0;

    this.channel = null;
    if (typeof BroadcastChannel === "function") {
      try {
        this.channel = new BroadcastChannel(CHANNEL_NAME);
        this.channel.onmessage = (event) => this._onChannelMessage(event);
      } catch {
        this.channel = null;
      }
    }

    this._onOnline = () => {
      if (this.latest && !this.inFlight) this._flush();
    };
    this._onVisibility = () => {
      if (document.visibilityState === "hidden") this.flushKeepalive();
    };
    this._onPageHide = () => this.flushKeepalive();
    this._onFocus = () => {
      if (this.latest && !this.inFlight) this._flush();
    };

    if (typeof window !== "undefined") {
      window.addEventListener("online", this._onOnline);
      window.addEventListener("pagehide", this._onPageHide);
      window.addEventListener("focus", this._onFocus);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this._onVisibility);
    }
  }

  /* ---- Queue persistence ------------------------------------------------ */

  _queueKey() {
    return `cloud-library:reader-progress:${this.bookId}`;
  }

  _readQueue() {
    try {
      const raw = localStorage.getItem(this._queueKey());
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return isPayload(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  _writeQueue(payload) {
    try {
      localStorage.setItem(this._queueKey(), JSON.stringify(payload));
    } catch {
      /* storage may be full or unavailable */
    }
  }

  _clearQueue() {
    try {
      localStorage.removeItem(this._queueKey());
    } catch {
      /* ignore */
    }
  }

  _persistIdb(payload) {
    idbPut(this.bookId, payload).catch(() => {});
  }

  /* ---- Status ----------------------------------------------------------- */

  _setStatus(state) {
    if (state === this._status) return;
    this._status = state;
    try {
      this.onStatus(state);
    } catch {
      /* status handlers must never break syncing */
    }
  }

  /* ---- Capture + debounce ---------------------------------------------- */

  /**
   * Record a new location. Repeated identical locations are ignored once the
   * server already has them so idle reading does not spam the API.
   * @param {{location:string, locationType?:"page"|"cfi", page?:number|null, percentage?:number}} loc
   */
  capture(loc) {
    if (this.destroyed || !loc) return;

    const location = loc.location != null ? String(loc.location) : "";
    if (!location) return;

    const payload = {
      location,
      locationType: loc.locationType === "cfi" ? "cfi" : "page",
      page: Number.isFinite(loc.page) ? Math.round(loc.page) : null,
      percentage: clampPercentage(loc.percentage),
      clientUpdatedAt: Date.now(),
      device: this.device,
    };

    // Nothing pending and the server already matches: skip the write entirely.
    if (
      !this.latest &&
      this.lastServer &&
      String(this.lastServer.location ?? "") === payload.location &&
      Number(this.lastServer.page ?? -1) === Number(payload.page ?? -1)
    ) {
      return;
    }

    this.latest = payload;
    this._writeQueue(payload);
    this._setStatus("saving");
    this._scheduleFlush();
  }

  _scheduleFlush(delay = DEBOUNCE_MS) {
    if (this.destroyed) return;
    window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = 0;
      this._flush();
    }, delay);

    if (delay > 0 && !this.maxTimer) {
      this.maxTimer = window.setTimeout(() => {
        this.maxTimer = 0;
        this._flush();
      }, MAX_WAIT_MS);
    }
  }

  _clearTimers() {
    if (this.debounceTimer) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = 0;
    }
    if (this.maxTimer) {
      window.clearTimeout(this.maxTimer);
      this.maxTimer = 0;
    }
  }

  /* ---- Sending ---------------------------------------------------------- */

  flushNow() {
    if (this.destroyed) return;
    this._clearTimers();
    this._flush();
  }

  _flush() {
    if (this.destroyed || this.inFlight) return;
    this._clearTimers();

    if (!this.latest) {
      const queued = this._readQueue();
      if (!queued) return;
      this.latest = queued;
    }

    const payload = this.latest;
    this.inFlight = true;
    this._setStatus("saving");

    this._send(payload)
      .then((server) => this._handleSuccess(payload, server))
      .catch((error) => this._handleError(payload, error))
      .finally(() => {
        this.inFlight = false;
        if (this.destroyed) return;
        if (this.latest && this.latest.clientUpdatedAt !== payload.clientUpdatedAt) {
          // A newer capture landed mid-flight; send the freshest payload now.
          this._flush();
        }
      });
  }

  async _send(payload) {
    const { data } = await api.patch(
      `/books/${encodeURIComponent(this.bookId)}/progress`,
      payload,
      { silent401: true },
    );
    return data;
  }

  _handleSuccess(payload, server) {
    this.backoff = 0;
    this.lastServer = server || payload;
    this._setStatus("saving");

    if (!this.latest || this.latest.clientUpdatedAt === payload.clientUpdatedAt) {
      this.latest = null;
      this._clearQueue();
      idbDelete(this.bookId).catch(() => {});
    }

    this._announce(this.lastServer);
    this._setStatus(this.latest ? "saving" : "saved");

    if (!this.latest) {
      window.setTimeout(() => {
        if (!this.destroyed && !this.latest && !this.inFlight) this._setStatus("idle");
      }, 1400);
    }
  }

  _handleError(payload, error) {
    const status = error?.status ?? 0;

    if (status === 409 && error?.code === CONFLICT_CODE) {
      const server = error?.details?.progress || null;
      const newestLocal = this.latest && this.latest.clientUpdatedAt > payload.clientUpdatedAt;
      if (newestLocal) {
        // Keep our newer edit and try again immediately.
        this._scheduleRetry(0);
        return;
      }
      // Adopt the server position (it is authoritative on conflict).
      this.latest = null;
      this._clearQueue();
      idbDelete(this.bookId).catch(() => {});
      this.lastServer = server || this.lastServer;
      if (server) this.onAdopt?.(server);
      this._setStatus(server ? "saved" : "idle");
      return;
    }

    // Non-retryable client errors: stop hammering, but keep the queue so a
    // later session (after re-auth, say) can still flush it.
    if (status === 400 || status === 401 || status === 403 || status === 404) {
      this._writeQueue(this.latest || payload);
      this._setStatus("idle");
      return;
    }

    // Network failure, 429 or 5xx: queue and back off.
    this._writeQueue(this.latest || payload);
    if (!this.latest) this.latest = payload;
    this._persistIdb(this.latest);
    this._setStatus("offline");
    this._scheduleRetry();
  }

  _scheduleRetry(explicitDelay) {
    if (this.destroyed) return;
    window.clearTimeout(this.retryTimer);
    let delay = explicitDelay;
    if (delay == null) {
      delay = BACKOFF_MS[Math.min(this.backoff, BACKOFF_MS.length - 1)];
      this.backoff += 1;
    }
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = 0;
      if (this.destroyed) return;
      if (this.latest) this._flush();
    }, delay);
  }

  /* ---- Restore ---------------------------------------------------------- */

  /**
   * Reconcile server progress with any locally queued payload.
   * Returns the location the reader should restore, or null.
   * @param {object|null} serverProgress
   * @returns {Promise<{location:string, locationType:string, page:number|null, percentage:number, source:string}|null>}
   */
  async restore(serverProgress) {
    this.lastServer = serverProgress || null;

    let idbLocal = null;
    try {
      idbLocal = await idbGet(this.bookId);
    } catch {
      idbLocal = null;
    }
    const candidate = newestPayload(this._readQueue(), idbLocal);

    const serverTime = serverProgress?.updatedAt ? Date.parse(serverProgress.updatedAt) : 0;
    if (candidate && candidate.clientUpdatedAt > serverTime) {
      this.latest = candidate;
      this._writeQueue(candidate);
      // Flush local-only progress right away (SPEC §8.4 initial load).
      this._scheduleFlush(0);
      return toLocation(candidate, "local");
    }

    // Discard a stale queue so it cannot resurrect on the next open.
    this._clearQueue();
    idbDelete(this.bookId).catch(() => {});

    if (serverProgress && serverProgress.location != null) {
      return toLocation(serverProgress, "server");
    }
    return null;
  }

  /* ---- Keepalive flush on exit ----------------------------------------- */

  flushKeepalive() {
    if (this.destroyed) return;
    const payload = this.latest || this._readQueue();
    if (!payload) return;

    // Persist first so a failed keepalive still survives the navigation.
    this._writeQueue(payload);
    this._persistIdb(payload);

    try {
      // `SendBeacon` cannot PATCH, so use a keepalive fetch (same-origin cookies).
      fetch(`/api/books/${encodeURIComponent(this.bookId)}/progress`, {
        method: "PATCH",
        credentials: "include",
        keepalive: true,
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      }).catch(() => {});
    } catch {
      /* keepalive is best effort */
    }
  }

  /* ---- Multi-tab -------------------------------------------------------- */

  _announce(progress) {
    if (!this.channel || !progress) return;
    try {
      this.channel.postMessage({ type: "progress", bookId: this.bookId, progress });
    } catch {
      /* ignore serialisation issues */
    }
  }

  _onChannelMessage(event) {
    const message = event?.data;
    if (!message || message.type !== "progress" || message.bookId !== this.bookId) return;
    const progress = message.progress;
    if (!progress || progress.location == null) return;
    this.lastServer = progress;
    this.onRemote?.(progress);
  }

  /* ---- Teardown --------------------------------------------------------- */

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this._clearTimers();
    if (this.retryTimer) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = 0;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this._onOnline);
      window.removeEventListener("pagehide", this._onPageHide);
      window.removeEventListener("focus", this._onFocus);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this._onVisibility);
    }
    if (this.channel) {
      try {
        this.channel.close();
      } catch {
        /* ignore */
      }
      this.channel = null;
    }
  }
}

/** Build a stable, human-readable device label for progress records. */
export function deviceLabel() {
  if (typeof navigator === "undefined") return "web";
  const coarse = window.matchMedia?.("(pointer: coarse)").matches;
  const width = window.screen?.width || window.innerWidth || 0;
  return `${coarse ? "mobile" : "desktop"}-${width || "web"}`;
}
