-- ============================================================================
-- Cloud Library — reading sessions for dashboard and stats
-- Cloudflare D1 (SQLite) migration 0004
--
-- Only the lightweight session log lives here. Dashboard layout preferences are
-- stored in the existing `user_preferences.ui_settings` JSON column (see
-- `GET/PATCH /api/settings`) rather than a separate table.
-- ============================================================================

CREATE TABLE reading_sessions (
  id          TEXT    PRIMARY KEY,
  user_id     TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  book_id     TEXT    NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  pages_read  INTEGER,
  created_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
);

CREATE INDEX idx_reading_sessions_user ON reading_sessions (user_id, started_at DESC);
CREATE INDEX idx_reading_sessions_book ON reading_sessions (book_id, started_at DESC);
