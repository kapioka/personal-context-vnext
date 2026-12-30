CREATE TABLE inspection_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  actor TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  review_day TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('started','success','noop','failed')),
  provenance TEXT NOT NULL CHECK(provenance IN ('client_report','server_commit','server_no_due')),
  reviewed_count INTEGER NOT NULL DEFAULT 0,
  failure_code TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX inspection_events_time ON inspection_events(created_at DESC);
CREATE TABLE inspection_issues (
  issue_id TEXT PRIMARY KEY NOT NULL,
  code TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','acknowledged','resolved')),
  detail_json TEXT NOT NULL CHECK(json_valid(detail_json)),
  first_detected_at TEXT NOT NULL,
  last_detected_at TEXT NOT NULL,
  resolved_at TEXT,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE inspection_actions (
  request_id TEXT PRIMARY KEY NOT NULL,
  issue_id TEXT NOT NULL REFERENCES inspection_issues(issue_id),
  actor TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('detected','acknowledge','note','resolved','reopened')),
  note TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX inspection_actions_issue ON inspection_actions(issue_id,created_at DESC);
CREATE TABLE inspection_monitor (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  enabled_at TEXT NOT NULL,
  last_checked_at TEXT
);
INSERT INTO inspection_monitor VALUES(1,strftime('%Y-%m-%dT%H:%M:%fZ','now'),NULL);
