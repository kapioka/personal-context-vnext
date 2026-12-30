const SENSITIVITY_RANK = { normal: 0, sensitive: 1, restricted: 2 };
const EVIDENCE_PER_ANCHOR = 16;
const MAX_DEPTH = 3;
const rank = alias => `CASE ${alias}.sensitivity WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 WHEN 'restricted' THEN 2 ELSE 3 END`;

// Only reverse explicit dependencies: source depended on/was derived from target.
// An evidence-bearing link still does not prove that its source is now incorrect.
const dependencies = `WITH edges AS MATERIALIZED (
  SELECT r.relation_id,r.relation_type,r.source_type,r.source_id,r.evidence_event_id,r.basis,r.sensitivity,r.created_at,r.rowid AS edge_order
  FROM relations r INDEXED BY idx_relations_target
  WHERE r.target_type='knowledge' AND r.target_id=?1 AND r.status='confirmed'
    ORDER BY r.rowid LIMIT ${EVIDENCE_PER_ANCHOR}
)
SELECT r.relation_id,r.relation_type,r.basis,r.evidence_event_id,
       r.source_type AS target_type,r.source_id AS target_id,
       COALESCE(k.title,t.title) AS title,COALESCE(k.version,t.version) AS version,
       COALESCE(k.status,t.status) AS status,COALESCE(k.updated_at,t.updated_at) AS updated_at
FROM edges r JOIN events e ON e.event_id=r.evidence_event_id
LEFT JOIN knowledge k ON r.source_type='knowledge' AND k.knowledge_id=r.source_id
  AND k.status IN ('active','candidate','needs_review') AND ${rank('k')}<=?2
LEFT JOIN tasks t ON r.source_type='task' AND t.task_id=r.source_id
  AND t.status IN ('open','in_progress','blocked','deferred','done') AND ${rank('t')}<=?2
WHERE r.relation_type IN ('depends_on','derived_from') AND r.created_at<=?3
  AND (k.knowledge_id IS NOT NULL OR t.task_id IS NOT NULL) AND ${rank('r')}<=?2 AND ${rank('e')}<=?2
  AND ((r.basis='explicit' AND e.evidence_basis IN ('user_explicit','user_confirmed','user_authored','external_source'))
    OR (r.basis='tool_verified' AND e.evidence_basis='tool_verified'))
ORDER BY r.edge_order`;

export async function buildCorrectionImpact(db, { id, correctionAt, normal, sensitivity }) {
  const budget = normal ? 6 : 4;
  const queryBudget = normal ? 5 : 3;
  const queue = [{ target_id: id, depth: 0 }];
  const seen = new Set([`knowledge/${id}`]);
  const items = [];
  let queries = 0;
  while (queue.length && items.length < budget && queries < queryBudget) {
    const current = queue.shift();
    const rows = (await db.prepare(dependencies).bind(current.target_id, SENSITIVITY_RANK[sensitivity ?? 'normal'], correctionAt).all()).results ?? [];
    queries++;
    for (const row of rows) {
      const key = `${row.target_type}/${row.target_id}`;
      if (seen.has(key)) continue;
      if (items.length === budget) break;
      seen.add(key);
      const next = {
        target_type: row.target_type, target_id: row.target_id, title: Array.from(row.title).slice(0,72).join(''),
        version: row.version, status: row.status, depth: current.depth + 1, premise_id: current.target_id,
        relation_id: row.relation_id, relation_type: row.relation_type, evidence_event_id: row.evidence_event_id,
        basis: row.basis, changed_after_correction: row.updated_at > correctionAt,
        proposed_action: row.target_type === 'task' ? 'recheck_task_decision' : 'recheck_conclusion_against_corrected_premise'
      };
      items.push(next);
      if (next.target_type === 'knowledge' && next.depth < MAX_DEPTH) queue.push(next);
    }
  }
  // Limits are static, not a count of hidden rows or an assertion of full coverage.
  return { state: 'candidate_only', coverage: 'bounded_not_exhaustive', max_depth: MAX_DEPTH, items };
}
