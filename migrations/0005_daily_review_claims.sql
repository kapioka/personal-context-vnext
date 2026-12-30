PRAGMA defer_foreign_keys = ON;

CREATE TABLE daily_review_claims (
  event_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  FOREIGN KEY (event_id) REFERENCES events(event_id) ON DELETE RESTRICT,
  FOREIGN KEY (run_id) REFERENCES daily_review_commits(run_id) ON DELETE RESTRICT
);

CREATE INDEX idx_daily_review_claims_run
  ON daily_review_claims (run_id, claimed_at);

INSERT INTO system_meta (key, value, updated_at)
VALUES ('schema_version', 'm5-daily-intelligence-2', CURRENT_TIMESTAMP)
ON CONFLICT(key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at;

PRAGMA defer_foreign_keys = OFF;
