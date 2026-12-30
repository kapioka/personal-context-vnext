// Lexical retrieval selects review candidates; it never establishes a relationship.
const generic = new Set(['context','knowledge','current','state','personal','policy','workflow','project','現在','状態','方針','知識','自分','確認']);
export function searchTerms(text) {
  const words = String(text ?? '').normalize('NFKC').toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}|[ァ-ヶー]{2,}|[一-龯]{2,}/gu) ?? [];
  return [...new Set(words.filter(word => !generic.has(word)))].slice(0, 16);
}
export async function findRelatedKnowledge(db, text, limit = 5, exclude = null, statementLimit = 600) {
  const terms = searchTerms(text);
  if (!terms.length) return [];
  const score = terms.map((_,i) => `(CASE WHEN instr(lower(title),?${i+1})>0 THEN 4 ELSE 0 END + CASE WHEN instr(lower(statement),?${i+1})>0 THEN 1 ELSE 0 END)`).join('+');
  const result = await db.prepare(`SELECT knowledge_id,kind,title,substr(statement,1,${statementLimit===300?300:600}) AS statement,status,confidence,sensitivity,version,content_hash,updated_at,
    (${score}) AS retrieval_score FROM knowledge
    WHERE status IN ('active','candidate','needs_review') AND sensitivity<>'restricted' AND knowledge_id<>?${terms.length+1}
      AND (${score})>0 ORDER BY retrieval_score DESC,updated_at DESC,knowledge_id ASC LIMIT ?${terms.length+2}`)
    .bind(...terms, exclude ?? '', limit).all();
  return result.results ?? [];
}
