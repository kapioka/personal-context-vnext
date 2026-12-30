import { DomainError } from "../domain/errors.js";
import { requireStableId } from "../domain/utils.js";

const entities = {
  event: ["events", "event_id", "summary"],
  knowledge: ["knowledge", "knowledge_id", "title"],
  task: ["tasks", "task_id", "title"],
  insight: ["insights", "insight_id", "title"]
};

// A bounded neighbourhood, exclusively from stored D1 links. No inferred edges.
export async function getDashboardConnections(db, query = {}) {
  const id = query.knowledge_id
    ? requireStableId(query.knowledge_id, "knowledge_id")
    : null;
  const focus = id
    ? await db.prepare("SELECT knowledge_id, title, kind, status FROM knowledge WHERE knowledge_id = ?1").bind(id).first()
    : await db.prepare("SELECT knowledge_id, title, kind, status FROM knowledge WHERE status != 'archived' ORDER BY updated_at DESC, knowledge_id ASC LIMIT 1").first();
  if (!focus) {
    if (id) throw new DomainError("knowledge_not_found", "Knowledge not found", 404);
    return { focus: null, nodes: [], edges: [], total_links: 0, truncated: false };
  }

  const results = await db.batch([
    db.prepare(`SELECT e.event_id, e.summary AS title, e.status, ks.relation
      FROM knowledge_sources ks JOIN events e ON e.event_id = ks.event_id
      WHERE ks.knowledge_id = ?1 ORDER BY e.captured_at DESC, e.event_id, ks.relation LIMIT 12`).bind(focus.knowledge_id),
    db.prepare(`SELECT * FROM relations WHERE status IN ('candidate', 'confirmed') AND
      ((source_type = 'knowledge' AND source_id = ?1) OR (target_type = 'knowledge' AND target_id = ?1))
      ORDER BY updated_at DESC, relation_id ASC LIMIT 12`).bind(focus.knowledge_id),
    db.prepare("SELECT COUNT(*) AS count FROM knowledge_sources WHERE knowledge_id = ?1").bind(focus.knowledge_id),
    db.prepare(`SELECT COUNT(*) AS count FROM relations WHERE status IN ('candidate', 'confirmed') AND
      ((source_type = 'knowledge' AND source_id = ?1) OR (target_type = 'knowledge' AND target_id = ?1))`).bind(focus.knowledge_id)
  ]);
  const focusKey = `knowledge/${focus.knowledge_id}`;
  const nodes = new Map([[focusKey, { key: focusKey, id: focus.knowledge_id, type: "knowledge", title: focus.title, status: focus.status, kind: focus.kind, available: true }]]);
  const edges = [];
  for (const row of results[0].results ?? []) {
    const key = `event/${row.event_id}`;
    nodes.set(key, { key, id: row.event_id, type: "event", title: row.title, status: row.status, available: true });
    edges.push({ id: `source/${row.event_id}/${row.relation}`, source: key, target: focusKey, label: row.relation, basis: "source", status: "recorded" });
  }
  const relations = results[1].results ?? [];
  const endpoints = new Map();
  for (const relation of relations) {
    for (const side of ["source", "target"]) {
      const type = relation[`${side}_type`];
      const entityId = relation[`${side}_id`];
      const key = `${type}/${entityId}`;
      if (!nodes.has(key)) endpoints.set(key, { key, id: entityId, type });
    }
    edges.push({ id: relation.relation_id, source: `${relation.source_type}/${relation.source_id}`, target: `${relation.target_type}/${relation.target_id}`, label: relation.relation_type, basis: relation.basis, confidence: relation.confidence, status: relation.status });
  }
  const known = [...endpoints.values()].filter(node => entities[node.type]);
  const fetched = known.length ? await db.batch(known.map(node => {
    const [table, idColumn, titleColumn] = entities[node.type];
    return db.prepare(`SELECT ${titleColumn} AS title, status FROM ${table} WHERE ${idColumn} = ?1`).bind(node.id);
  })) : [];
  for (const node of endpoints.values()) nodes.set(node.key, { ...node, title: node.id, available: false });
  known.forEach((node, index) => {
    const row = fetched[index]?.results?.[0];
    if (row) nodes.set(node.key, { ...node, ...row, available: true });
  });
  const total = Number(results[2].results?.[0]?.count ?? 0) + Number(results[3].results?.[0]?.count ?? 0);
  return { focus: focusKey, nodes: [...nodes.values()], edges, total_links: total, truncated: total > edges.length };
}
