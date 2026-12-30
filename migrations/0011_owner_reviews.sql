-- Owner review history is append-only. Original capture and daily receipts remain intact.
CREATE TABLE owner_review_actions (
  request_id TEXT PRIMARY KEY NOT NULL REFERENCES work_item_requests(request_id),
  source_type TEXT NOT NULL CHECK(source_type IN ('event','knowledge')),
  source_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  source_revision TEXT NOT NULL,
  expected_daily_request TEXT,
  action TEXT NOT NULL CHECK(action IN ('approve','correct','defer')),
  result_status TEXT NOT NULL,
  reason TEXT NOT NULL,
  before_json TEXT NOT NULL CHECK(json_valid(before_json)),
  after_json TEXT NOT NULL CHECK(json_valid(after_json)),
  evidence_event_id TEXT REFERENCES events(event_id),
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(source_type,source_id,version)
);
CREATE INDEX idx_owner_review_source ON owner_review_actions(source_type,source_id,version DESC);
DROP VIEW events_with_review_status;
CREATE VIEW events_with_review_status AS
SELECT e.event_id,e.source_type,e.source_key,e.occurred_at,e.captured_at,
  e.summary,e.payload_json,e.evidence_basis,e.sensitivity,
  COALESCE(o.result_status,r.status,e.status) AS status,e.content_hash,e.created_at,e.updated_at
FROM events e LEFT JOIN daily_review_receipts r
  ON r.event_id=e.event_id AND r.event_revision=e.content_hash
LEFT JOIN owner_review_actions o ON o.request_id=(
  SELECT a.request_id FROM owner_review_actions a
  WHERE a.source_type='event' AND a.source_id=e.event_id AND a.source_revision=e.content_hash
    AND a.expected_daily_request IS r.request_id
  ORDER BY a.version DESC LIMIT 1
);
