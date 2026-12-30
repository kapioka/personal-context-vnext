CREATE TABLE cron_job_state (
  job TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  lease_id TEXT,
  lease_until TEXT,
  last_slot TEXT,
  last_success_at TEXT,
  failure_code TEXT
);
