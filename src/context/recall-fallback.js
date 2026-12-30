// CPersona-inspired bounded lexical recall; no embeddings, persistent index,
// source-text retrieval, inferred relations, or learned aliases. Scores select
// candidates only; relative ranking must never establish factual credibility.
export const RECALL_CORPUS_CAP = 2000;
const generic = new Set(['現在','情報','確認','状態','設定','内容','方法','記憶','過去','今回','について','教えて','お願い','どう','何','the','and','what','how','about','please','年','月','日','度','時','間','人','物','円','事','方','点']);
export function recallPlan(query) {
  const q = query.normalize('NFKC').toLowerCase().trim();
  if (/(?:ない|なし|除外|禁止|不要|未確認|ではなく|以外|中止)/u.test(q)) return null;
  // Preserve identifiers, punctuation, quantities and polarity. A Japanese
  // noun-to-noun possessive connector can be removed only at script boundaries;
  // every remaining non-generic segment must match literally in the same row.
  // Free trigram similarity is deliberately withheld: a shared suffix can hide
  // a changed name/colour/location. FTS5/trigram needs independent holdout gates.
  const segmented = q.replace(/(?<=[\p{Script=Han}\p{Script=Katakana}])の(?=[\p{Script=Han}\p{Script=Katakana}])/gu,' ');
  const parts = [...new Set(segmented.split(/\s+/u).filter(Boolean))];
  if (parts.length >= 2 && parts.length <= 8 && parts.some(p => p.length >= 3) && parts.every(p => (p.length >= 2 || /^\p{Script=Han}$/u.test(p)) && !generic.has(p))) {
    return {kind:'all_terms', tokens:parts.sort((a,b)=>b.length-a.length).map(token=>({token,left:/^[a-z0-9]/u.test(token),right:/[a-z0-9]$/u.test(token)})), minimum:parts.length};
  }
  return null;
}
// All ranking inputs come from current, permitted Knowledge only. SQL values
// are bound. No query text is interpolated. Absolute coverage gate BEFORE rank
// (unlike min/max alone, which makes a lone weak hit score 1).
// Do not let a shorter code or number match inside a longer one. A first
// occurrence with ambiguous boundaries is conservatively refused.
const hit = field => `(instr(lower(e.${field}),t.token)>0
  AND (NOT t.left_boundary OR instr(lower(e.${field}),t.token)=1 OR substr(lower(e.${field}),instr(lower(e.${field}),t.token)-1,1) NOT GLOB '[a-z0-9_-]')
  AND (NOT t.right_boundary OR substr(lower(e.${field}),instr(lower(e.${field}),t.token)+length(t.token),1) NOT GLOB '[a-z0-9_-]'))`;
export function fallbackCtes() {
  const titleHit=hit('title'), statementHit=hit('statement');
  return `eligible AS MATERIALIZED (
    SELECT knowledge_id,title,statement FROM knowledge
    WHERE ?2 IS NULL AND ?3 IS NOT NULL
      AND CASE sensitivity WHEN 'restricted' THEN 2 WHEN 'sensitive' THEN 1 ELSE 0 END<=?1
      AND status IN ('active','candidate','needs_review')
      AND (valid_from IS NULL OR julianday(valid_from)<=julianday('now'))
      AND (valid_to IS NULL OR julianday(valid_to)>julianday('now'))
    LIMIT ${RECALL_CORPUS_CAP+1}
  ), terms AS MATERIALIZED (SELECT json_extract(value,'$.token') token,json_extract(value,'$.left') left_boundary,json_extract(value,'$.right') right_boundary FROM json_each(?5,'$.tokens')),
  narrowed AS MATERIALIZED (
    SELECT e.* FROM eligible e
    WHERE (SELECT count(*) FROM eligible)<=${RECALL_CORPUS_CAP}
      AND (instr(lower(e.title),json_extract(?5,'$.tokens[0].token'))>0 OR instr(lower(e.statement),json_extract(?5,'$.tokens[0].token'))>0)
  ), scores AS MATERIALIZED (
    SELECT e.knowledge_id,
      sum(CASE WHEN ${titleHit} OR ${statementHit} THEN 1 ELSE 0 END) AS coverage,
      sum(CASE WHEN ${titleHit} THEN 1 ELSE 0 END) AS title_hits,
      sum(CASE WHEN ${statementHit} THEN 1 ELSE 0 END) AS statement_hits
    FROM narrowed e CROSS JOIN terms t
    GROUP BY e.knowledge_id
  ), matches AS MATERIALIZED (
    SELECT k.*,s.coverage,s.title_hits,s.statement_hits FROM scores s JOIN knowledge k USING(knowledge_id)
    WHERE s.coverage>=json_extract(?5,'$.minimum')
    ORDER BY s.coverage DESC,s.title_hits DESC,s.statement_hits DESC,
      CASE k.status WHEN 'active' THEN 0 ELSE 1 END,k.updated_at DESC,k.knowledge_id LIMIT ?4
  )`;
}
export const fallbackOrder = `k.coverage DESC,k.title_hits DESC,k.statement_hits DESC,CASE k.status WHEN 'active' THEN 0 ELSE 1 END,`;
