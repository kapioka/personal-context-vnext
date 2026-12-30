CREATE TABLE engineering_issue_sync (
 repository TEXT PRIMARY KEY, generation TEXT, last_attempt_at TEXT, last_success_at TEXT,
 last_trigger TEXT, status TEXT NOT NULL DEFAULT 'never_fetched', error_code TEXT,
 retry_after TEXT, lease_id TEXT, lease_until TEXT, pages INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE engineering_issue_cache (
 repository TEXT NOT NULL, generation TEXT NOT NULL, issue_id TEXT NOT NULL,
 number INTEGER NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('open','closed')),
 url TEXT NOT NULL, labels_json TEXT NOT NULL CHECK(json_valid(labels_json)), milestone TEXT,
 updated_at TEXT NOT NULL, fetched_at TEXT NOT NULL,
 availability TEXT NOT NULL DEFAULT 'available' CHECK(availability IN ('available','unavailable')),
 PRIMARY KEY(repository,generation,issue_id), UNIQUE(repository,generation,number)
);
CREATE TABLE work_item_links (
 link_id TEXT PRIMARY KEY, left_type TEXT NOT NULL, left_id TEXT NOT NULL,
 right_type TEXT NOT NULL, right_id TEXT NOT NULL,
 relation TEXT NOT NULL CHECK(relation IN ('same_case','related')),
 active INTEGER NOT NULL CHECK(active IN (0,1)), version INTEGER NOT NULL,
 basis TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE work_item_requests (
 request_id TEXT PRIMARY KEY, actor TEXT NOT NULL, fingerprint TEXT NOT NULL,
 result_json TEXT NOT NULL CHECK(json_valid(result_json)), created_at TEXT NOT NULL
);
CREATE TABLE task_situation_revisions (
 request_id TEXT PRIMARY KEY REFERENCES work_item_requests(request_id),
 task_id TEXT NOT NULL REFERENCES tasks(task_id), version INTEGER NOT NULL,
 task_version INTEGER NOT NULL, current_state TEXT NOT NULL, next_step TEXT NOT NULL,
 evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)), actor TEXT NOT NULL,
 created_at TEXT NOT NULL, UNIQUE(task_id,version)
);
CREATE TABLE external_reflection_outbox (
 outbox_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id),
 repository TEXT NOT NULL, issue_id TEXT NOT NULL, intent TEXT NOT NULL CHECK(intent='close'),
 status TEXT NOT NULL CHECK(status IN ('pending','observed')),
 evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)), created_at TEXT NOT NULL,
 observed_at TEXT, request_id TEXT NOT NULL REFERENCES work_item_requests(request_id)
);
CREATE TABLE cognitive_notices (
 notice_id TEXT PRIMARY KEY, notice_day TEXT NOT NULL, relation_id TEXT NOT NULL REFERENCES relations(relation_id),
 relation_version INTEGER NOT NULL, title TEXT NOT NULL, evidence_basis TEXT NOT NULL,
 created_at TEXT NOT NULL, source_refs_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(source_refs_json)), UNIQUE(relation_id,relation_version)
);
CREATE TABLE task_evidence_refs (
 task_id TEXT NOT NULL REFERENCES tasks(task_id), ref_type TEXT NOT NULL CHECK(ref_type IN ('issue','artifact','deploy','acceptance')),
 ref_id TEXT NOT NULL, version INTEGER NOT NULL, detail_json TEXT NOT NULL CHECK(json_valid(detail_json)),
 request_id TEXT NOT NULL REFERENCES work_item_requests(request_id), created_at TEXT NOT NULL,
 PRIMARY KEY(task_id,ref_type,ref_id)
);
CREATE INDEX engineering_cache_generation ON engineering_issue_cache(repository,generation);
CREATE INDEX work_links_left ON work_item_links(left_type,left_id,active);
CREATE INDEX work_links_right ON work_item_links(right_type,right_id,active);
CREATE INDEX outbox_pending ON external_reflection_outbox(status,created_at);
