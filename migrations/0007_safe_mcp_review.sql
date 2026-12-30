-- Forward-only protocol extension; no existing domain row is rewritten.
CREATE TABLE mcp_review_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT UNIQUE NOT NULL,
  actor TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  scope_json TEXT NOT NULL CHECK(json_valid(scope_json)),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  created_at TEXT NOT NULL
);
CREATE TABLE daily_review_receipt_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT UNIQUE NOT NULL,
  actor TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK(json_valid(result_json)),
  created_at TEXT NOT NULL
);
CREATE TABLE daily_review_receipts (
  request_id TEXT NOT NULL REFERENCES daily_review_receipt_requests(request_id),
  run_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES events(event_id),
  event_revision TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('processed','needs_review','archived')),
  resolution TEXT NOT NULL CHECK(resolution IN ('applied','no_entity_required','deferred')),
  created_at TEXT NOT NULL,
  PRIMARY KEY(event_id,event_revision)
);
CREATE INDEX idx_review_receipts_run ON daily_review_receipts(run_id);
CREATE TABLE mcp_scope_assertions (
  assertion_id TEXT PRIMARY KEY NOT NULL,
  valid INTEGER NOT NULL CHECK(valid=1)
);
CREATE TABLE mcp_explicit_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  actor TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  created_at TEXT NOT NULL
);
CREATE VIEW events_with_review_status AS
SELECT e.event_id,e.source_type,e.source_key,e.occurred_at,e.captured_at,
  e.summary,e.payload_json,e.evidence_basis,e.sensitivity,
  COALESCE(r.status,e.status) AS status,e.content_hash,e.created_at,e.updated_at
FROM events e LEFT JOIN daily_review_receipts r
  ON r.event_id=e.event_id AND r.event_revision=e.content_hash;
INSERT INTO system_meta(key,value,updated_at) VALUES('mcp_schema_version','safe-review-1',CURRENT_TIMESTAMP)
ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at;
