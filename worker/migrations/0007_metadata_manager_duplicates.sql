-- ============================================================================
-- Cloud Library — metadata manager and duplicate detection
-- Cloudflare D1 (SQLite) migration 0007
--
-- NOTE: `books.file_hash` already exists in 0001_init.sql (with a UNIQUE
-- partial index). This migration only adds a non-unique lookup index that the
-- duplicate scanner can use without touching the existing constraint.
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_books_file_hash
  ON books (file_hash)
  WHERE file_hash IS NOT NULL;

-- Per-user record of duplicate groups an admin has dismissed. Stored as a
-- opaque group key produced by the scanner (mode-specific), so a dismissed
-- group never resurfaces for that user.
CREATE TABLE duplicate_dismissals (
  id         TEXT    PRIMARY KEY,
  user_id    TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  group_key  TEXT    NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
);

CREATE UNIQUE INDEX uq_duplicate_dismissals
  ON duplicate_dismissals (user_id, group_key);
