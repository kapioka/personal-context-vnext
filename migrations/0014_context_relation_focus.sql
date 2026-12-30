-- Additive, optional focused Relation read indexes. No row rewrite; ordinary
-- one-hop retrieval still uses idx_relations_source/target. Apply before code.
CREATE INDEX IF NOT EXISTS idx_relations_focus_source
  ON relations(source_type, source_id, status, relation_type)
  WHERE basis IN ('explicit','tool_verified')
    AND confidence IN ('confirmed','high') AND evidence_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_relations_focus_target
  ON relations(target_type, target_id, status, relation_type)
  WHERE basis IN ('explicit','tool_verified')
    AND confidence IN ('confirmed','high') AND evidence_event_id IS NOT NULL;
