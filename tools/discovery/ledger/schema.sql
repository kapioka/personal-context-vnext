-- Isolated pilot schema. NOT in migrations/ and never applied by normal deployment.
-- No transcript or proposal body; only exact scope/version/source identities and digests.
CREATE TABLE rediscovery_scope_admissions (
  scope_id TEXT PRIMARY KEY NOT NULL,
  owner_actor TEXT NOT NULL,
  purpose_id TEXT NOT NULL,
  target_knowledge_id TEXT NOT NULL REFERENCES knowledge(knowledge_id),
  target_version INTEGER NOT NULL CHECK(target_version>0),
  target_hash TEXT NOT NULL,
  policy_knowledge_id TEXT NOT NULL REFERENCES knowledge(knowledge_id),
  policy_version INTEGER NOT NULL CHECK(policy_version>0),
  policy_hash TEXT NOT NULL,
  owner_event_id TEXT NOT NULL REFERENCES events(event_id),
  owner_event_hash TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  state TEXT NOT NULL CHECK(state IN ('open','closed','blocked','request_only')),
  baseline TEXT NOT NULL CHECK(baseline IN ('verified_new','unknown')),
  UNIQUE(owner_actor,target_knowledge_id,purpose_id)
);
CREATE TABLE rediscovery_evidence_keys (
  scope_id TEXT NOT NULL REFERENCES rediscovery_scope_admissions(scope_id),
  knowledge_id TEXT NOT NULL REFERENCES knowledge(knowledge_id),
  knowledge_version INTEGER NOT NULL CHECK(knowledge_version>0),
  knowledge_hash TEXT NOT NULL,
  source_event_id TEXT NOT NULL REFERENCES events(event_id),
  source_event_hash TEXT NOT NULL,
  substantive_key TEXT NOT NULL CHECK(length(substantive_key) BETWEEN 3 AND 200),
  PRIMARY KEY(scope_id,knowledge_id,knowledge_version)
);
CREATE TABLE rediscovery_proposal_receipts (
  request_id TEXT PRIMARY KEY NOT NULL,
  owner_actor TEXT NOT NULL,
  scope_id TEXT NOT NULL REFERENCES rediscovery_scope_admissions(scope_id),
  scope_revision INTEGER NOT NULL,
  evidence_id TEXT NOT NULL REFERENCES knowledge(knowledge_id),
  evidence_version INTEGER NOT NULL,
  evidence_key TEXT NOT NULL,
  assessment_digest TEXT NOT NULL,
  proposal_digest TEXT NOT NULL,
  ordinary_count INTEGER NOT NULL CHECK(ordinary_count BETWEEN 0 AND 1),
  transport_kind TEXT NOT NULL CHECK(transport_kind IN ('configured_dot','scheduled_work')),
  target_digest TEXT NOT NULL,
  run_day TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('reserved','attempted','recorded','unknown')),
  reserved_at TEXT NOT NULL,
  attempted_at TEXT,
  recorded_at TEXT,
  message_id TEXT,
  observer_run_id TEXT,
  daily_request_id TEXT,
  reserved_by TEXT,
  claimed_by TEXT,
  confirmed_by TEXT,
  UNIQUE(scope_id,evidence_key),
  UNIQUE(owner_actor,run_day),
  UNIQUE(owner_actor,message_id),
  UNIQUE(owner_actor,observer_run_id),
  CHECK(observer_run_id IS NULL OR (state='recorded' AND transport_kind='scheduled_work')),
  CHECK(state<>'recorded' OR transport_kind<>'scheduled_work' OR observer_run_id IS NOT NULL),
  CHECK((state='reserved' AND attempted_at IS NULL AND message_id IS NULL AND recorded_at IS NULL)
     OR (state IN ('attempted','unknown') AND attempted_at IS NOT NULL AND message_id IS NULL AND recorded_at IS NULL)
     OR (state='recorded' AND attempted_at IS NOT NULL AND message_id IS NOT NULL AND recorded_at IS NOT NULL))
);
CREATE INDEX idx_rediscovery_scope_state ON rediscovery_proposal_receipts(scope_id,state);

CREATE TABLE rediscovery_admission_receipts (
 approval_id TEXT PRIMARY KEY NOT NULL,
 scope_id TEXT NOT NULL UNIQUE REFERENCES rediscovery_scope_admissions(scope_id),
 actor TEXT NOT NULL, plan_digest TEXT NOT NULL, admitted_at TEXT NOT NULL
);
