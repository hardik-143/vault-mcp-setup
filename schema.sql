CREATE TABLE IF NOT EXISTS notes (
  path  TEXT PRIMARY KEY,
  etag  TEXT NOT NULL,
  size  INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  title TEXT
);
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(path, title, body, tokenize = 'porter unicode61');
