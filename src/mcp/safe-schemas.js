import * as z from 'zod/v4';
import { CONFIDENCES, EVIDENCE_BASES, KNOWLEDGE_KINDS, TASK_STATUSES, INSIGHT_TYPES, RELATION_BASES } from '../domain/constants.js';

export const id = z.string().trim().min(3).max(200).regex(/^[A-Za-z0-9._:-]+$/);
const text = max => z.string().trim().min(1).max(max);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const sensitivity = z.enum(['normal','sensitive']);
const sources = z.array(id).min(1).max(5);
const common = { operation_id: id, sensitivity: sensitivity.default('normal') };
const confidence = z.enum(CONFIDENCES).default('unknown');
// Small canonical set for normal review; unsupported relationships go to needs_review.
export const SAFE_RELATION_TYPES = ['related_to','supports','contradicts','depends_on','supports_task','implements','derived_from'];
export const additionSchema = z.discriminatedUnion('type', [
  z.object({ ...common, type: z.literal('knowledge_create'), knowledge_id: id,
    kind: z.enum(KNOWLEDGE_KINDS), title: text(500), statement: text(4000),
    scope: z.object({ project: text(300).optional() }).strict().default({}),
    status: z.enum(['candidate','active','needs_review']).default('candidate'), confidence,
    source_event_ids: sources }).strict(),
  z.object({ ...common, type: z.literal('knowledge_add_source'), target_id: id,
    event_id: id, relation: z.enum(['supports','context']).default('context') }).strict(),
  z.object({ ...common, type: z.literal('task_create'), task_id: id, title: text(500),
    description: text(4000).optional(), project_key: text(300).optional(),
    due_at: text(100).optional(), origin_event_id: id }).strict(),
  z.object({ ...common, type: z.literal('relation_create'), relation_id: id,
    source_type: z.enum(['event','knowledge','task','insight']), source_id: id,
    target_type: z.enum(['event','knowledge','task','insight']), target_id: id,
    relation_type: z.enum(SAFE_RELATION_TYPES), basis: z.enum(RELATION_BASES).default('inferred'),
    status: z.enum(['candidate','confirmed']).default('candidate'), confidence, evidence_event_id: id }).strict(),
  z.object({ ...common, type: z.literal('insight_create'), insight_id: id,
    insight_type: z.enum(INSIGHT_TYPES), title: text(500), statement: text(4000), confidence,
    source_event_ids: sources }).strict()
]);
export const scopeFields = { batch_id: id, batch_version: id };
export const scopedContextSchema = z.object({ ...scopeFields, limit: z.number().int().min(1).max(10).default(3) }).strict();
export const additionsSchema = z.object({ ...scopeFields, request_id: id, run_id: id,
  context_snapshot_id: id, additions: z.array(additionSchema).max(20),
  model: text(200).optional(), scheduled_for: text(100).optional() }).strict();
export const outcomesSchema = z.object({ ...scopeFields, request_id: id, run_id: id,
  outcomes: z.array(z.object({ event_id: id, status: z.enum(['processed','needs_review','archived']),
    resolution: z.enum(['applied','no_entity_required','deferred']) }).strict()).max(5) }).strict();
export const dailyReviewSchema = additionsSchema.extend({ outcomes: outcomesSchema.shape.outcomes }).strict();
export const reviewPacketSchema = z.object({ limit: z.number().int().min(1).max(5).default(5),
  context_limit: z.number().int().min(1).max(10).default(3), include_reporting: z.boolean().optional() }).strict();
export const reviewResultSchema = z.object({ request_id: id.optional(), run_id: id.optional(),
  request_ids: z.array(id).min(1).max(6).optional(), include_reporting: z.boolean().optional() }).strict().refine(
  input => input.request_ids ? !input.request_id && !input.run_id : !!input.request_id && input.include_reporting === undefined,
  'Use request_id with optional run_id, or request_ids with optional include_reporting');
export const reviseSchema = z.object({ request_id: id, target_id: id, expected_revision: revision,
  evidence_event_id: id, reason: text(1000),
  patch: z.object({ title: text(500).optional(), statement: text(4000).optional(),
    status: z.enum(['candidate','active','needs_review','archived']).optional() }).strict()
    .refine(value => Object.keys(value).length > 0, 'Empty patch') }).strict();
export const transitionSchema = z.object({ request_id: id, task_id: id, expected_revision: revision,
  expected_status: z.enum(TASK_STATUSES), new_status: z.enum(TASK_STATUSES),
  evidence_event_id: id, reason: text(1000), deferred_until: text(100).optional() }).strict();
export const captureKnowledgeSchema = z.object({
  kind: z.enum(KNOWLEDGE_KINDS).optional(),
  status: z.enum(['active','candidate','needs_review']).optional(),
  replaces: z.object({ knowledge_id: id, expected_version: revision }).strict().optional(),
  conflicts_with: id.optional()
}).strict().refine(value => !(value.replaces && value.conflicts_with), 'Choose correction or unresolved conflict');
export const captureSchema = z.object({ capture_id: id, summary: text(1600),
  evidence_basis: z.enum(EVIDENCE_BASES).describe('Actual source, not confidence: user statement / confirmation / authored material; AI proposal / inference; observed tool evidence; external source. Never automatically upgrade.'), sensitivity: z.enum(['normal','sensitive','restricted']).optional(),
  occurred_at: text(100).optional(), source_ref: text(1000).optional(),
  signal_types: z.array(z.enum(['decision','state_change','task','task_completed','preference','policy','workflow','problem','resolution','failure','lesson','connection','principle','counterexample','supersedes_candidate','fact','requirement','insight','open_loop'])).max(16).optional(),
  knowledge: captureKnowledgeSchema.describe('Optional classification. Default saves Knowledge immediately. Use candidate for tentative content; conflicts_with only for unresolved contradictions. replaces requires an explicit user correction and an observed target version. Never invent IDs or approval.').optional(),
  details: z.object({ project: text(300).optional(), title: text(500).optional(),
    next_step: text(600).optional(), unresolved: z.array(text(400)).max(8).optional(),
    facts: z.array(z.object({ key: id, value: text(500) }).strict()).max(12).optional()
  }).strict().describe('Entire details object: at most 8192 UTF-8 JSON bytes including keys/punctuation, in addition to per-field limits.').optional() }).strict();
export const writeOutputSchema = z.object({ ok: z.literal(true), duplicate: z.boolean(), request_id: id,
  batch_id: id.optional(), run_id: id.optional(), status: z.enum(['additions_ready','success','partial','noop','applied']),
  applied_count: z.number().int().min(0).max(20),
  results: z.array(z.object({ operation_id: id, status: z.enum(['applied','duplicate']), entity_id: id.optional() }).strict()).max(20),
  event_outcomes: z.object({ total: z.number().int().min(0).max(5), processed: z.number().int().min(0).max(5),
    needs_review: z.number().int().min(0).max(5), archived: z.number().int().min(0).max(5), applied_events: z.number().int().min(0).max(5) }).strict().optional(),
  connection_review: z.object({reviewed:z.number().int().min(0).max(3),empty_reason:z.enum(['no_due','daily_limit_reached']).nullable()}).strict().optional(),
  revision: revision.optional() }).strict();
