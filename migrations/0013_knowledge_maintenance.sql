CREATE TABLE knowledge_maintenance_plans (
 plan_id TEXT PRIMARY KEY NOT NULL,
 actor TEXT NOT NULL,
 fingerprint TEXT NOT NULL,
 input_hash TEXT NOT NULL,
 decisions_json TEXT NOT NULL,
 scope_json TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 next_index INTEGER NOT NULL DEFAULT 0 CHECK(next_index>=0),
 status TEXT NOT NULL CHECK(status IN ('approved','completed','cancelled')),
 approved_at TEXT NOT NULL
);
CREATE TABLE knowledge_maintenance_reviews (
 request_id TEXT NOT NULL REFERENCES knowledge_connection_requests(request_id),
 knowledge_id TEXT NOT NULL REFERENCES knowledge(knowledge_id),
 knowledge_version INTEGER NOT NULL,
 review_day TEXT NOT NULL,
 outcome TEXT NOT NULL CHECK(outcome IN ('related','no_relation','deferred')),
 reason TEXT NOT NULL,
 context_json TEXT NOT NULL,
 created_at TEXT NOT NULL,
 plan_id TEXT NOT NULL REFERENCES knowledge_maintenance_plans(plan_id),
 PRIMARY KEY(knowledge_id,knowledge_version,review_day)
);
CREATE INDEX knowledge_maintenance_review_day ON knowledge_maintenance_reviews(review_day);
CREATE VIEW knowledge_connection_review_history AS
 SELECT request_id,knowledge_id,knowledge_version,review_day,outcome,reason,context_json,created_at FROM knowledge_connection_reviews
 UNION ALL
 SELECT request_id,knowledge_id,knowledge_version,review_day,outcome,reason,context_json,created_at FROM knowledge_maintenance_reviews;
