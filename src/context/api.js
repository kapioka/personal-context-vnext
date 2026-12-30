import { duplicateReviewEnabled } from './duplicate-review.js';
import { temporalRecallEnabled } from './temporal-recall.js';
import { jsonResponse } from '../http.js';
import { memoryReviewEnabled } from './memory-review.js';
import { readJsonObject } from '../domain/utils.js';
import { getContextPacket, getExpansionReadiness, getResumeCapsule, relatedKnowledgeEnabled, scopedRelationEnabled, requireContextEnabled, saveResumeCapsule } from './service.js';

export async function handleContextApi(request, env, requestId, actor) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/v1/context/')) return null;
  requireContextEnabled(env);
  const path = url.pathname;
  const ok = result => jsonResponse({ ok: true, ...result, request_id: requestId });
  const packetOptions = { temporalRecallEnabled:temporalRecallEnabled(env,actor),duplicateReviewEnabled:duplicateReviewEnabled(env,actor),scopedRelationEnabled:scopedRelationEnabled(env,actor), wipLimit: env.COGNITIVE_WIP_LIMIT, lexicalRecallEnabled: env.CONTEXT_LEXICAL_RECALL_ENABLED === 'true', relatedKnowledgeEnabled: relatedKnowledgeEnabled(env, actor), memoryReviewEnabled: memoryReviewEnabled(env, actor) };
  if (path === '/api/v1/context/packet' && request.method === 'GET') {
    return ok({ packet: await getContextPacket(env.DB, Object.fromEntries(url.searchParams), packetOptions) });
  }
  if (path === '/api/v1/context/packet' && request.method === 'POST') {
    return ok({ packet: await getContextPacket(env.DB, await readJsonObject(request, 16 * 1024), packetOptions) });
  }
  if (path === '/api/v1/context/capsule' && request.method === 'POST') {
    return ok(await saveResumeCapsule(env.DB, await readJsonObject(request, 16 * 1024), actor));
  }
  if (path === '/api/v1/context/capsule' && request.method === 'GET') {
    return ok({ capsule: await getResumeCapsule(env.DB, Object.fromEntries(url.searchParams), url.searchParams.has('version') ? Number(url.searchParams.get('version')) : null) });
  }
  if (path === '/api/v1/context/expansion' && request.method === 'GET') return ok({ expansion: { ...await getExpansionReadiness(env.DB), ...(packetOptions.memoryReviewEnabled ? { memory_review_enabled: true, memory_review_related_enabled: packetOptions.relatedKnowledgeEnabled } : {}) } });
  return null;
}
