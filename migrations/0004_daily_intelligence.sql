PRAGMA defer_foreign_keys = ON;

CREATE TABLE daily_review_commits (
  run_id TEXT PRIMARY KEY NOT NULL,
  batch_id TEXT NOT NULL,
  bundle_hash TEXT NOT NULL,
  mode TEXT NOT NULL
    CHECK (mode IN ('normal', 'deferred', 'noop')),
  model TEXT,
  source_event_ids_json TEXT NOT NULL
    CHECK (json_valid(source_event_ids_json)),
  source_count INTEGER NOT NULL
    CHECK (source_count >= 0 AND source_count <= 50),
  operation_count INTEGER NOT NULL
    CHECK (operation_count >= 0 AND operation_count <= 50),
  status TEXT NOT NULL
    CHECK (status IN ('running', 'success', 'partial', 'deferred', 'failed', 'noop')),
  failure_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES review_runs(run_id) ON DELETE RESTRICT
);

CREATE INDEX idx_daily_review_commits_status
  ON daily_review_commits (status, updated_at DESC);

CREATE TABLE daily_review_sources (
  run_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  target_status TEXT
    CHECK (
      target_status IS NULL OR
      target_status IN ('processed', 'needs_review', 'archived')
    ),
  applied_at TEXT,
  PRIMARY KEY (run_id, event_id),
  UNIQUE (run_id, position),
  FOREIGN KEY (run_id) REFERENCES daily_review_commits(run_id) ON DELETE RESTRICT,
  FOREIGN KEY (event_id) REFERENCES events(event_id) ON DELETE RESTRICT
);

CREATE INDEX idx_daily_review_sources_event
  ON daily_review_sources (event_id);

CREATE TABLE daily_review_operations (
  run_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  operation_type TEXT NOT NULL
    CHECK (operation_type IN (
      'knowledge_create',
      'knowledge_add_source',
      'knowledge_update',
      'task_create',
      'task_transition',
      'relation_create',
      'insight_create'
    )),
  target_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, operation_id),
  UNIQUE (run_id, position),
  FOREIGN KEY (run_id) REFERENCES daily_review_commits(run_id) ON DELETE RESTRICT
);

CREATE INDEX idx_daily_review_operations_status
  ON daily_review_operations (run_id, status, position);

INSERT INTO system_component_status (
  component, status, last_success_at, failure_code, detail_json, updated_at
) VALUES (
  'daily_review', 'not_configured', NULL, NULL, '{}', CURRENT_TIMESTAMP
)
ON CONFLICT(component) DO NOTHING;

INSERT INTO system_meta (key, value, updated_at)
VALUES ('schema_version', 'm5-daily-intelligence-1', CURRENT_TIMESTAMP)
ON CONFLICT(key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at;

PRAGMA defer_foreign_keys = OFF;
