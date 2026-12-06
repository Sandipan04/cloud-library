/**
 * session-tracker.js — records active reading time for the reader.
 *
 * Time only accrues while the tab is visible. Every 60 s (and on
 * `visibilitychange` / `pagehide`) the active segment is closed and flushed to
 * `POST /api/reading/sessions`. Anything that fails to send is queued in
 * `localStorage` and retried on the next load, so a lost connection never drops
 * reading time on the floor.
 */

import { readingApi } from "../api.js";

const QUEUE_KEY = "cloud-library:reading-session-queue";
const FLUSH_INTERVAL_MS = 60_000;
const TICK_MS = 5_000;
const MAX_SESSION_MS = 6 * 60 * 60 * 1000; // worker clamps to 6 h
const MIN_SESSION_MS = 1_000;
const BATCH_SIZE = 20; // worker accepts ≤ 20 per request

function isValidSession(session) {
  return (
    session &&
    typeof session.bookId === "string" &&
    Number.isFinite(session.startedAt) &&
    Number.isFinite(session.endedAt) &&
    Number.isFinite(session.durationMs)
  );
}

function readQueue() {
  try {
    const raw = JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter(isValidSession) : [];
  } catch {
    return [];
  }
}

function writeQueue(queue) {
  try {
    if (queue.length === 0) localStorage.removeItem(QUEUE_KEY);
    else localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  } catch {
    /* localStorage can be unavailable; the in-memory queue still flushes. */
  }
}

export class ReadingSessionTracker {
  /**
   * @param {object} options
   * @param {string} options.bookId
   * @param {(count:number)=>void} [options.onRecorded] callback after a flush
   */
  constructor({ bookId, onRecorded = null } = {}) {
    this.bookId = bookId;
    this.onRecorded = typeof onRecorded === "function" ? onRecorded : null;

    this.started = false;
    this.visible = document.visibilityState !== "hidden";
    this.segmentStart = this.visible ? Date.now() : null;
    this.lastFlush = Date.now();
    this.tickTimer = null;

    /** Sessions waiting to be sent; seeded from a previous load. */
    this.pending = readQueue();

    this._onVisibility = this._onVisibility.bind(this);
    this._onPageHide = this._onPageHide.bind(this);
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.visible = document.visibilityState !== "hidden";
    this.segmentStart = this.visible ? Date.now() : null;
    this.lastFlush = Date.now();

    document.addEventListener("visibilitychange", this._onVisibility);
    window.addEventListener("pagehide", this._onPageHide);
    this.tickTimer = window.setInterval(() => this._tick(), TICK_MS);

    // Retry anything queued from a previous session.
    if (this.pending.length) this._flush();
  }

  stop() {
    if (!this.started) return;
    this.flushNow();
    this.started = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    document.removeEventListener("visibilitychange", this._onVisibility);
    window.removeEventListener("pagehide", this._onPageHide);
  }

  /** Capture the active segment and flush everything queued. */
  flushNow({ keepalive = false } = {}) {
    this._capture();
    return this._flush({ keepalive });
  }

  /* ---- internals -------------------------------------------------------- */

  _tick() {
    if (Date.now() - this.lastFlush >= FLUSH_INTERVAL_MS) this.flushNow();
  }

  _onVisibility() {
    if (document.visibilityState === "hidden") {
      // Use keepalive so the flush survives the tab going to the background.
      this.flushNow({ keepalive: true });
      this.visible = false;
      this.segmentStart = null;
    } else {
      this.visible = true;
      this.segmentStart = Date.now();
    }
  }

  _onPageHide() {
    this.flushNow({ keepalive: true });
  }

  /** Close the current segment into a session object, starting a new segment. */
  _takeSession(now = Date.now()) {
    if (this.segmentStart == null) return null;
    const startedAt = this.segmentStart;
    this.segmentStart = now; // next segment begins immediately

    let durationMs = now - startedAt;
    if (durationMs < MIN_SESSION_MS) return null;
    durationMs = Math.min(durationMs, MAX_SESSION_MS);
    const endedAt = Math.min(now, startedAt + durationMs);

    return {
      bookId: this.bookId,
      startedAt,
      endedAt,
      durationMs: Math.round(durationMs),
    };
  }

  _capture() {
    const session = this._takeSession();
    if (session) this.pending.push(session);
    this.lastFlush = Date.now();
  }

  async _flush({ keepalive = false } = {}) {
    if (!this.pending.length) return;

    // Remove the batch from the queue *before* sending so a retry can't
    // double-count it; re-queue in front of anything newer on failure.
    const batch = this.pending.slice(0, BATCH_SIZE);
    this.pending = this.pending.slice(batch.length);
    writeQueue(this.pending);

    try {
      await readingApi.recordSessions(batch, keepalive ? { keepalive: true } : undefined);
      this.onRecorded?.(batch.length);
    } catch {
      this.pending = batch.concat(this.pending);
      writeQueue(this.pending);
      return;
    }

    // Drain any remaining batches that didn't fit in this request.
    if (this.pending.length && !keepalive) this._flush();
  }
}
