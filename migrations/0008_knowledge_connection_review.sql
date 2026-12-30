CREATE TABLE knowledge_connection_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  actor TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE knowledge_connection_reviews (
  request_id TEXT NOT NULL REFERENCES knowledge_connection_requests(request_id),
  knowledge_id TEXT NOT NULL REFERENCES knowledge(knowledge_id),
  knowledge_version INTEGER NOT NULL,
  review_day TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('related','no_relation','deferred')),
  reason TEXT NOT NULL,
  context_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(knowledge_id,knowledge_version,review_day)
);
CREATE INDEX knowledge_connection_review_day ON knowledge_connection_reviews(review_day);
