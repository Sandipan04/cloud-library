-- ============================================================================
-- Cloud Library — metadata center
-- Cloudflare D1 (SQLite) migration 0003
--
-- Adds per-field metadata locks, per-library provider priority, a global
-- provider-priority default and a lookup index for source provenance.
--
-- NOTE: `books.source_provider` and `books.source_id` already exist in 0001.
-- ============================================================================

-- JSON array of locked metadata field names (whitelisted in the Worker).
ALTER TABLE books ADD COLUMN locked_fields TEXT NOT NULL DEFAULT '[]';

-- JSON array of provider ids; NULL means "inherit the global priority".
ALTER TABLE libraries ADD COLUMN provider_priority TEXT;

-- Global provider priority default. Editable by admins via the API.
INSERT OR IGNORE INTO app_settings (key, value)
VALUES ('metadata.provider_priority', '["google_books","open_library","hardcover"]');

-- Fast lookups of a book by its upstream source record.
CREATE INDEX IF NOT EXISTS idx_books_source ON books (source_provider, source_id);
