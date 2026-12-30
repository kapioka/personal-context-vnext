PRAGMA defer_foreign_keys = ON;

CREATE TABLE system_component_status (
  component TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('ok', 'degraded', 'failed', 'not_configured')),
  last_success_at TEXT,
  failure_code TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(detail_json)),
  updated_at TEXT NOT NULL
);

CREATE TABLE system_failures (
  failure_id TEXT PRIMARY KEY NOT NULL,
  component TEXT NOT NULL,
  failure_code TEXT NOT NULL,
  classification TEXT NOT NULL
    CHECK (classification IN ('transient', 'deterministic', 'external', 'unknown')),
  retryable INTEGER NOT NULL
    CHECK (retryable IN (0, 1)),
  detail_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(detail_json)),
  occurred_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX idx_system_failures_component_time
  ON system_failures (component, occurred_at DESC);
CREATE INDEX idx_system_failures_unresolved
  ON system_failures (resolved_at, occurred_at DESC);

CREATE TABLE backup_runs (
  backup_id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL
    CHECK (kind IN ('time_travel_checkpoint', 'sql_export', 'restore_drill')),
  status TEXT NOT NULL
    CHECK (status IN ('running', 'success', 'failed')),
  source_database TEXT,
  environment TEXT,
  bookmark TEXT,
  artifact_ref TEXT,
  sha256 TEXT,
  size_bytes INTEGER
    CHECK (size_bytes IS NULL OR size_bytes >= 0),
  counts_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(counts_json)),
  failure_code TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX idx_backup_runs_started_at
  ON backup_runs (started_at DESC);
CREATE INDEX idx_backup_runs_status
  ON backup_runs (status, started_at DESC);

INSERT INTO system_component_status (
  component, status, last_success_at, failure_code, detail_json, updated_at
) VALUES
  ('mcp', 'not_configured', NULL, NULL, '{}', CURRENT_TIMESTAMP),
  ('backup', 'not_configured', NULL, NULL, '{}', CURRENT_TIMESTAMP)
ON CONFLICT(component) DO NOTHING;

INSERT INTO system_meta (key, value, updated_at)
VALUES ('schema_version', 'm7-resilience-1', CURRENT_TIMESTAMP)
ON CONFLICT(key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at;

PRAGMA defer_foreign_keys = OFF;
