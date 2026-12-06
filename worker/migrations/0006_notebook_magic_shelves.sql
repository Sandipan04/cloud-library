CREATE TABLE magic_shelves (
  id          TEXT    PRIMARY KEY,
  user_id     TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name        TEXT    NOT NULL CHECK (length(trim(name)) > 0),
  icon        TEXT,
  filter_json TEXT    NOT NULL DEFAULT '{"match":"all","rules":[]}'
                      CHECK (json_valid(filter_json)),
  position    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
  updated_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
);
CREATE UNIQUE INDEX uq_magic_shelves_name
  ON magic_shelves (user_id, name COLLATE NOCASE);
CREATE INDEX idx_magic_shelves_user
  ON magic_shelves (user_id, position, created_at);
