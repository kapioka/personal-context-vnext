PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS system_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO system_meta (key, value)
VALUES ('schema_version', 'm1-core-1');

INSERT OR IGNORE INTO system_meta (key, value)
VALUES ('runtime_source_of_truth', 'd1');

CREATE TABLE IF NOT EXISTS system_write_probes (
  probe_id TEXT PRIMARY KEY NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
