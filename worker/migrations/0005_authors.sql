CREATE TABLE authors (
  id           TEXT    PRIMARY KEY,
  name         TEXT    NOT NULL CHECK (length(trim(name)) > 0),
  name_key     TEXT    NOT NULL,
  sort_name    TEXT,
  bio          TEXT,
  photo_r2_key TEXT,
  links_json   TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(links_json)),
  created_at   INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
  updated_at   INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
);
CREATE UNIQUE INDEX uq_authors_name_key ON authors (name_key);
CREATE INDEX idx_authors_sort ON authors (sort_name, name);
