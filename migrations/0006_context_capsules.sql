-- Additive extension: core domain and Daily Review schema remain unchanged.
CREATE TABLE resume_capsule_revisions (
  request_id TEXT PRIMARY KEY NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('task', 'project')),
  target_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  content_json TEXT NOT NULL CHECK (json_valid(content_json)),
  content_hash TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (target_type, target_id, version)
);
CREATE INDEX idx_capsule_target ON resume_capsule_revisions(target_type, target_id, version DESC);
INSERT INTO system_meta (key, value, updated_at)
VALUES ('context_schema_version', 'context-capsules-1', CURRENT_TIMESTAMP)
ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
