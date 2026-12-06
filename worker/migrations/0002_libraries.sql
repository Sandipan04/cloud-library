CREATE TABLE libraries (
  id          TEXT    PRIMARY KEY,
  parent_id   TEXT    REFERENCES libraries (id) ON DELETE CASCADE,
  name        TEXT    NOT NULL CHECK (length(trim(name)) > 0),
  description TEXT,
  icon        TEXT,
  position    INTEGER NOT NULL DEFAULT 0,
  created_by  TEXT    REFERENCES users (id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
  updated_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
);

-- Expression index so NULL parent_ids still collide on duplicate names.
CREATE UNIQUE INDEX uq_libraries_parent_name
  ON libraries (IFNULL(parent_id, ''), name COLLATE NOCASE);
CREATE INDEX idx_libraries_parent   ON libraries (parent_id, position, created_at);
CREATE INDEX idx_libraries_position ON libraries (position, created_at);

-- Seed the default library (idempotent; stable id reused by the backfill).
INSERT OR IGNORE INTO libraries (id, name, icon, position)
VALUES ('00000000-0000-0000-0000-000000000001', 'Library', 'library', 0);

-- Attach the column, then migrate existing books into the default library.
ALTER TABLE books ADD COLUMN library_id TEXT
  REFERENCES libraries (id) ON DELETE SET NULL;
UPDATE books SET library_id = '00000000-0000-0000-0000-000000000001'
 WHERE library_id IS NULL;
CREATE INDEX idx_books_library ON books (library_id, created_at DESC);

CREATE TRIGGER trg_libraries_touch
AFTER UPDATE ON libraries
FOR EACH ROW
WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE libraries SET updated_at = (strftime('%s','now') * 1000) WHERE id = NEW.id;
END;
