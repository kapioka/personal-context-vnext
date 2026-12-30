PRAGMA defer_foreign_keys = ON;

CREATE TABLE events (
  event_id TEXT PRIMARY KEY NOT NULL,
  source_type TEXT NOT NULL,
  source_key TEXT NOT NULL,
  occurred_at TEXT,
  captured_at TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(payload_json)),
  evidence_basis TEXT NOT NULL
    CHECK (evidence_basis IN (
      'user_explicit',
      'user_confirmed',
      'user_authored',
      'assistant_proposal',
      'assistant_inference',
      'tool_verified',
      'external_source'
    )),
  sensitivity TEXT NOT NULL DEFAULT 'normal'
    CHECK (sensitivity IN ('normal', 'sensitive', 'restricted')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processed', 'needs_review', 'archived')),
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (source_type, source_key)
);

CREATE INDEX idx_events_status_captured_at
  ON events (status, captured_at);
CREATE INDEX idx_events_evidence_basis
  ON events (evidence_basis);
CREATE INDEX idx_events_content_hash
  ON events (content_hash);

CREATE TABLE knowledge (
  knowledge_id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL
    CHECK (kind IN (
      'decision',
      'preference',
      'policy',
      'workflow',
      'state',
      'fact',
      'lesson',
      'requirement'
    )),
  title TEXT NOT NULL,
  statement TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(scope_json)),
  status TEXT NOT NULL DEFAULT 'candidate'
    CHECK (status IN ('candidate', 'active', 'needs_review', 'superseded', 'archived')),
  confidence TEXT NOT NULL DEFAULT 'unknown'
    CHECK (confidence IN ('confirmed', 'high', 'medium', 'low', 'tentative', 'unknown')),
  sensitivity TEXT NOT NULL DEFAULT 'normal'
    CHECK (sensitivity IN ('normal', 'sensitive', 'restricted')),
  valid_from TEXT,
  valid_to TEXT,
  superseded_by_id TEXT,
  content_hash TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_mutation_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (superseded_by_id) REFERENCES knowledge(knowledge_id) ON DELETE RESTRICT
);

CREATE INDEX idx_knowledge_kind_status
  ON knowledge (kind, status);
CREATE INDEX idx_knowledge_updated_at
  ON knowledge (updated_at);
CREATE INDEX idx_knowledge_sensitivity
  ON knowledge (sensitivity);

CREATE TABLE knowledge_sources (
  knowledge_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'supports'
    CHECK (relation IN ('supports', 'contradicts', 'supersedes', 'context')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (knowledge_id, event_id, relation),
  FOREIGN KEY (knowledge_id) REFERENCES knowledge(knowledge_id) ON DELETE RESTRICT,
  FOREIGN KEY (event_id) REFERENCES events(event_id) ON DELETE RESTRICT
);

CREATE INDEX idx_knowledge_sources_event
  ON knowledge_sources (event_id);

CREATE TABLE knowledge_revisions (
  revision_id TEXT PRIMARY KEY NOT NULL,
  knowledge_id TEXT NOT NULL,
  revision_no INTEGER NOT NULL CHECK (revision_no >= 1),
  before_json TEXT CHECK (before_json IS NULL OR json_valid(before_json)),
  after_json TEXT NOT NULL CHECK (json_valid(after_json)),
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (knowledge_id, revision_no),
  UNIQUE (mutation_id),
  FOREIGN KEY (knowledge_id) REFERENCES knowledge(knowledge_id) ON DELETE RESTRICT
);

CREATE INDEX idx_knowledge_revisions_knowledge
  ON knowledge_revisions (knowledge_id, revision_no);

CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'in_progress', 'blocked', 'deferred', 'done', 'cancelled', 'archived')),
  project_key TEXT,
  due_at TEXT,
  deferred_until TEXT,
  origin_event_id TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal'
    CHECK (sensitivity IN ('normal', 'sensitive', 'restricted')),
  content_hash TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_mutation_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (origin_event_id) REFERENCES events(event_id) ON DELETE RESTRICT
);

CREATE INDEX idx_tasks_status_due_at
  ON tasks (status, due_at);
CREATE INDEX idx_tasks_project_status
  ON tasks (project_key, status);

CREATE TABLE relations (
  relation_id TEXT PRIMARY KEY NOT NULL,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  basis TEXT NOT NULL DEFAULT 'inferred'
    CHECK (basis IN ('explicit', 'inferred', 'tool_verified')),
  confidence TEXT NOT NULL DEFAULT 'tentative'
    CHECK (confidence IN ('confirmed', 'high', 'medium', 'low', 'tentative', 'unknown')),
  status TEXT NOT NULL DEFAULT 'candidate'
    CHECK (status IN ('candidate', 'confirmed', 'rejected', 'archived')),
  evidence_event_id TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal'
    CHECK (sensitivity IN ('normal', 'sensitive', 'restricted')),
  content_hash TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_mutation_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (evidence_event_id) REFERENCES events(event_id) ON DELETE RESTRICT
);

CREATE INDEX idx_relations_source
  ON relations (source_type, source_id, status);
CREATE INDEX idx_relations_target
  ON relations (target_type, target_id, status);

CREATE TABLE insights (
  insight_id TEXT PRIMARY KEY NOT NULL,
  type TEXT NOT NULL
    CHECK (type IN ('connection', 'insight', 'opportunity', 'reframe', 'anti_loop')),
  title TEXT NOT NULL,
  statement TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'candidate'
    CHECK (status IN ('candidate', 'accepted', 'tried', 'useful', 'not_useful', 'implemented', 'dismissed', 'stale', 'archived')),
  confidence TEXT NOT NULL DEFAULT 'tentative'
    CHECK (confidence IN ('confirmed', 'high', 'medium', 'low', 'tentative', 'unknown')),
  sensitivity TEXT NOT NULL DEFAULT 'normal'
    CHECK (sensitivity IN ('normal', 'sensitive', 'restricted')),
  content_hash TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_mutation_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_insights_type_status
  ON insights (type, status);
CREATE INDEX idx_insights_updated_at
  ON insights (updated_at);

CREATE TABLE insight_sources (
  insight_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'supports'
    CHECK (relation IN ('supports', 'contradicts', 'context')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (insight_id, event_id, relation),
  FOREIGN KEY (insight_id) REFERENCES insights(insight_id) ON DELETE RESTRICT,
  FOREIGN KEY (event_id) REFERENCES events(event_id) ON DELETE RESTRICT
);

CREATE INDEX idx_insight_sources_event
  ON insight_sources (event_id);

CREATE TABLE review_runs (
  run_id TEXT PRIMARY KEY NOT NULL,
  scheduled_for TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL
    CHECK (status IN ('running', 'success', 'partial', 'deferred', 'failed', 'noop')),
  model TEXT,
  events_seen INTEGER NOT NULL DEFAULT 0 CHECK (events_seen >= 0),
  knowledge_created INTEGER NOT NULL DEFAULT 0 CHECK (knowledge_created >= 0),
  knowledge_updated INTEGER NOT NULL DEFAULT 0 CHECK (knowledge_updated >= 0),
  tasks_updated INTEGER NOT NULL DEFAULT 0 CHECK (tasks_updated >= 0),
  relations_created INTEGER NOT NULL DEFAULT 0 CHECK (relations_created >= 0),
  insights_created INTEGER NOT NULL DEFAULT 0 CHECK (insights_created >= 0),
  needs_review_count INTEGER NOT NULL DEFAULT 0 CHECK (needs_review_count >= 0),
  failure_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_review_runs_scheduled_for
  ON review_runs (scheduled_for);
CREATE INDEX idx_review_runs_status
  ON review_runs (status, started_at);

CREATE TABLE migration_ledger (
  source_system TEXT NOT NULL,
  source_key TEXT NOT NULL,
  source_revision TEXT,
  checksum TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  result TEXT NOT NULL
    CHECK (result IN ('imported', 'merged', 'canonicalized', 'archived', 'skipped', 'needs_review')),
  reason TEXT,
  migrated_at TEXT NOT NULL,
  PRIMARY KEY (source_system, source_key)
);

CREATE INDEX idx_migration_ledger_result
  ON migration_ledger (result);
CREATE INDEX idx_migration_ledger_target
  ON migration_ledger (target_type, target_id);

INSERT INTO system_meta (key, value, updated_at)
VALUES ('schema_version', 'm3-domain-1', CURRENT_TIMESTAMP)
ON CONFLICT(key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at;

PRAGMA defer_foreign_keys = OFF;
