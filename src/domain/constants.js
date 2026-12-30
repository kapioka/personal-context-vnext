export const EVIDENCE_BASES = [
  "user_explicit",
  "user_confirmed",
  "user_authored",
  "assistant_proposal",
  "assistant_inference",
  "tool_verified",
  "external_source"
];

export const USER_EVIDENCE_BASES = new Set([
  "user_explicit",
  "user_confirmed",
  "user_authored"
]);

export const INDEPENDENT_EVIDENCE_BASES = new Set([
  "user_explicit",
  "user_confirmed",
  "user_authored",
  "tool_verified",
  "external_source"
]);

export const SENSITIVITIES = ["normal", "sensitive", "restricted"];
export const EVENT_STATUSES = ["pending", "processed", "needs_review", "archived"];
export const KNOWLEDGE_KINDS = [
  "decision",
  "preference",
  "policy",
  "workflow",
  "state",
  "fact",
  "lesson",
  "requirement"
];
export const KNOWLEDGE_STATUSES = ["candidate", "active", "needs_review", "superseded", "archived"];
export const CONFIDENCES = ["confirmed", "high", "medium", "low", "tentative", "unknown"];
export const TASK_STATUSES = ["open", "in_progress", "blocked", "deferred", "done", "cancelled", "archived"];
export const RELATION_BASES = ["explicit", "inferred", "tool_verified"];
export const RELATION_STATUSES = ["candidate", "confirmed", "rejected", "archived"];
export const INSIGHT_TYPES = ["connection", "insight", "opportunity", "reframe", "anti_loop"];
export const INSIGHT_STATUSES = [
  "candidate",
  "accepted",
  "tried",
  "useful",
  "not_useful",
  "implemented",
  "dismissed",
  "stale",
  "archived"
];
