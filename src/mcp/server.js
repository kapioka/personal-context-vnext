import { duplicateReviewEnabled } from '../context/duplicate-review.js';
import { temporalRecallEnabled } from '../context/temporal-recall.js';
import { memoryReviewEnabled, MEMORY_VIEWS, REVIEW_TRIGGERS } from '../context/memory-review.js';
import { getDailyReviewPacket, commitDailyReview, getDailyReviewResult } from '../daily-review/atomic-review.js';
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { connectionReviewSchema, commitKnowledgeConnectionReview } from './knowledge-connections.js';
import { getKnowledgeConnectionReview } from './knowledge-connections.js';
import {maintenanceProposalSchema,maintenanceApprovalSchema,maintenanceReadSchema,maintenanceApplySchema,
 previewKnowledgeMaintenance,approveKnowledgeMaintenance,getKnowledgeMaintenance,applyKnowledgeMaintenance} from './knowledge-maintenance.js';
import {maintenanceContextSchema,getKnowledgeMaintenanceContext} from './maintenance-context.js';
import { getInspectionStatus, getInspectionSummary, recordInspectionEvent, recordInspectionFailure, recordInspectionAction, runInspectionMonitor } from '../inspection/service.js';
import * as z from "zod/v4";

import { DomainError } from "../domain/errors.js";
import { emergencyReadOnly } from '../runtime/cost-guard.js';
import { diagnosticCode } from './diagnostics.js';
import { prepareMcpSchema } from './schema-metadata.js';
import { museCaptureSchema } from './muse-capture.js';
import { isMcpPath } from './paths.js';
import { safeLog } from '../system/release.js';
import { captureContextEvent } from "../capture/service.js";
import { contextEnabled, getContextPacket, relatedKnowledgeEnabled, scopedRelationEnabled, FOCUSED_RELATION_TYPES, saveResumeCapsule } from "../context/service.js";
import { getTaskMonitoringTargets } from '../domain/task-monitoring.js';
import { dailyReviewSchema, reviewPacketSchema, reviewResultSchema, captureSchema, captureKnowledgeSchema, reviseSchema, transitionSchema, writeOutputSchema } from './safe-schemas.js';
import { explicitMutation } from './safe-review.js';
import {
  commitReviewBundle,
  getDailyReviewBatch,
  getRelatedContext
} from "../daily-review/service.js";
import {
  listComponentStatuses,
  recordComponentStatus
} from "../resilience/status.js";
import {
  systemHealth,
  systemReadiness
} from "../system/health.js";

const sourceOutcomeSchema = z.object({
  event_id: z.string().min(3).max(200),
  status: z.enum(["processed", "needs_review", "archived"])
}).strict();

const operationSchema = z.object({
  operation_id: z.string().min(3).max(200),
  type: z.enum([
    "knowledge_create",
    "knowledge_add_source",
    "knowledge_update",
    "task_create",
    "task_transition",
    "relation_create",
    "insight_create"
  ]),
  target_id: z.string().min(3).max(200).optional(),
  input: z.record(z.string(), z.unknown())
}).strict();

const reviewBundleSchema = z.object({
  run_id: z.string().min(3).max(200),
  mode: z.enum(["normal", "deferred", "noop"]).default("normal"),
  model: z.string().trim().min(1).max(200)
    .describe("Client-declared model provenance; required for normal/deferred, not authorization or provider attestation")
    .optional(),
  scheduled_for: z.string().min(1).max(100).optional(),
  failure_code: z.string().min(1).max(200).optional(),
  batch_id: z.string().min(3).max(200),
  source_event_ids: z.array(z.string().min(3).max(200)).max(50),
  operations: z.array(operationSchema).max(50),
  outcomes: z.array(sourceOutcomeSchema).max(50)
}).strict();

const stableId = z.string().min(3).max(200).regex(/^[A-Za-z0-9._:-]+$/);
const sensitivity = z.enum(['normal', 'sensitive', 'restricted']);
const contextInput = z.object({
  target_type: z.enum(['task', 'project', 'knowledge']),
  target_id: z.string().min(1).max(300).optional(),
  mode: z.enum(['normal', 'low_load']).optional(),
  query: z.string().min(1).max(200).optional(),
  observed_facts: z.record(stableId, z.string().min(1).max(300)).optional(),
  sensitivity: sensitivity.optional()
}).strict().refine(value => value.target_type === 'knowledge' || Boolean(value.target_id), 'Task/project requires target_id');
const focusedRelationField = z.enum(FOCUSED_RELATION_TYPES).optional().describe('With related=one_hop and one explicit Knowledge ID only: filter to this relation type with confirmed status, strong confidence and explicit/tool-verified visible evidence. Partial view; not all links.');
const profiles = new Map();
// Cache one immutable schema per advertised combination instead of growing a
// separate matrix of wrappers for every feature. New fields are absent when off.
function contextProfile({expand,memory,temporal,scoped,duplicate}) {
 duplicate=memory&&duplicate; scoped=expand&&scoped;
 const key=[expand,memory,temporal,scoped,duplicate].map(Number).join('');
 if(profiles.has(key))return profiles.get(key);
 if(!expand&&!memory&&!temporal)return contextInput;
 const fields={
  ...(expand?{related:scoped?z.enum(['one_hop','two_hop']).optional().describe('Two-hop requires one explicit Knowledge ID and relation type. Known stored scope, current validity, bounded strong-evidence paths; no transitive assertion.'):z.literal('one_hop').optional().describe('Read one hop of stored relations from a Knowledge ID or query.'),relation_type:focusedRelationField}:{}),
  ...(memory?{memory_view:z.enum(MEMORY_VIEWS).optional().describe('Explicit read-only derived topic brief or targeted owner review.'),review_trigger:z.enum(REVIEW_TRIGGERS).optional(),review_query:z.string().min(1).max(100).optional().describe('Optional narrow term to locate possible related material.')}:{}),
  ...(temporal?{as_of:z.string().min(20).max(24).optional().describe('Explicit UTC instant for historical validity, not current instruction.'),known_at:z.string().min(20).max(24).optional().describe('Optional UTC cutoff for recorded Knowledge; defaults to as_of.')}:{}),
  ...(duplicate?{review_duplicates:z.literal(true).optional().describe('Explicit candidate-only exact duplicate review during dreaming_review; no edits or merges.')}:{}),

 };
 const schema=contextInput.safeExtend(fields)
 .refine(v=>!v.related||(v.target_type==='knowledge'&&Boolean(v.target_id||v.query)),'Related Knowledge requires a Knowledge ID or query')
 .refine(v=>!v.relation_type||(['one_hop','two_hop'].includes(v.related)&&v.target_type==='knowledge'&&Boolean(v.target_id)&&!v.query&&!v.memory_view),'Focused Relation requires one explicit Knowledge ID and relation type')
 .refine(v=>v.related!=='two_hop'||!!v.relation_type,'Two-hop requires a relation type')
 .refine(v=>!(v.as_of||v.known_at)||(v.as_of&&v.target_type==='knowledge'&&Boolean(v.target_id)!==Boolean(v.query)&&!v.related&&!v.relation_type&&!v.memory_view&&!v.review_query&&!v.review_trigger&&!v.observed_facts&&!v.review_duplicates),'Temporal recall requires one explicit ID or query and UTC instant')
 .refine(v=>!v.review_duplicates||v.memory_view==='dreaming_review','Duplicate candidates require dreaming_review');
 const prepared=prepareMcpSchema(schema,'input');profiles.set(key,prepared);return prepared;
}

function toolDefinitions(safeReview) {
  const targetFields = {
    target_type: z.enum(['task', 'project']), target_id: z.string().min(1).max(300)
  };
  return {
    get_context_packet: {
      title: 'Resume with Minimal Context',
      description: 'Read saved Knowledge immediately with target_type=knowledge: optional target_id reads one record; optional query searches bounded Knowledge with source evidence and uncertainty. Without either, read recent Knowledge. Task/project resume remains available. Candidates and needs_review are not confirmed facts. Default sensitivity is normal; request higher sensitivity only when relevant and authorized. Separate from Daily Review. Use a short distinct name or keyword first. If a necessary record is missing or results are ambiguous, at most one narrower or alternative-word retrieval; inspect status/scope/version/source. When the related/relation_type fields are advertised and a particular relation is needed, read an identified Knowledge ID with one_hop and the relevant relation_type. No results or truncated results are not proof of absence.',
      inputSchema: contextInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    save_resume_capsule: {
      title: 'Save Resume Capsule',
      description: 'Save concise resume information with retained revisions. Reuse request_id and identical input for retries; reload on version conflict. expected_version=0 creates the first capsule. Store only goal/current state/next step and short unresolved conditions, never transcripts. This does not confirm a Decision or complete Tasks. Preserve source sensitivity and evidence.',
      inputSchema: z.object({ ...targetFields, request_id: stableId, expected_version: z.number().int().min(0),
        goal: z.string().min(1).max(800), current_state: z.string().min(1).max(1000), next_step: z.string().min(1).max(600),
        unresolved: z.array(z.string().min(1).max(400)).max(8).optional(),
        invalidation_conditions: z.array(z.string().min(1).max(400)).max(8).optional(),
        references: z.array(z.object({ type: z.enum(['task','knowledge','event']), id: stableId, revision: z.string().min(1).max(100) }).strict()).max(8).optional(),
        decision_checks: z.array(z.object({ knowledge_id: stableId, version: z.number().int().min(1),
          conditions: z.array(z.object({ key: stableId, value: z.string().min(1).max(300) }).strict()).max(4),
          reopen_conditions: z.array(z.string().min(1).max(400)).max(4).optional() }).strict()).max(4).optional(),
        evidence_basis: z.enum(['user_explicit','user_confirmed','user_authored','assistant_proposal','assistant_inference','tool_verified','external_source']),
        sensitivity: sensitivity.optional()
      }).strict(),
      outputSchema: safeReview ? z.object({ saved: z.literal(true), duplicate: z.boolean(),
        capsule: z.object({ request_id: stableId, version: z.number().int().min(1), evidence_basis: z.string(), sensitivity, updated_at: z.string() }).strict() }).strict() : undefined,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
    },
    get_inspection_status: {
      title:'Read Inspection Status',
      description:'Read current-revision coverage and live inspection warnings. Use summary_only=true for counts and findings without Knowledge or history pages. The default includes retained issues/actions and execution history, with offset for remaining Knowledge. Acknowledged is not resolved. Coverage does not prove semantic correctness or all-pair comparison.',
      inputSchema:z.object({offset:z.number().int().min(0).max(100000).optional(),history_offset:z.number().int().min(0).max(100000).optional(),summary_only:z.boolean().optional()}).strict(),
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}
    },
    capture_context_event: {
      title: "Capture Personal Context Event",
      description:
        "Save reusable meaning, its source Event and immediately usable Knowledge atomically. Default is active for independent evidence, candidate for inference or unresolved content. Use knowledge.status for tentative content, conflicts_with for an unresolved contradiction, and replaces only for an explicit user correction with a read target ID/version (owner credentials only). Never silently overwrite conflicting decisions. Event pending means daily enrichment, not waiting for saving approval. Report knowledge.status from the result; null means Event-only (restricted or legacy capture). Store concise meaning and structured facts, never transcripts or hidden reasoning. For a new record, put one clear subject and one independently reusable meaning in summary, preserve important names/numbers/units/deadlines/conditions there; do not hide them only in details. A short details.title may contain up to two established synonyms/alternate names that do not change the meaning. Do not invent aliases, tags or Relations, do not re-save existing records only for search, and keep uncertainty/evidence intact. The entire details object serialized as UTF-8 JSON must be at most 8 KiB, including keys and punctuation; per-field limits also apply. The 64 KiB limit covers the entire HTTP JSON-RPC body including framing and metadata, not just arguments. evidence_basis describes the actual source: user_explicit=the user's statement/request, user_confirmed=the user's explicit confirmation, user_authored=user-written material, assistant_proposal=an AI suggestion, assistant_inference=an AI deduction, tool_verified=observed tool evidence, external_source=external material. Do not promote evidence to a stronger category. Reuse capture_id and identical content only for authorized recovery; stop on rejection without transformed payloads or automatic retries. On failure report the observed error code and request ID when available; absent logs alone never prove a host refusal.",
      inputSchema: safeReview ? captureSchema : z.object({
        capture_id: z.string().min(3).max(200)
          .regex(/^[A-Za-z0-9._:-]+$/),
        occurred_at: z.string().min(1).max(100).optional(),
        summary: z.string().min(1).max(1600),
        evidence_basis: z.enum([
          "user_explicit",
          "user_confirmed",
          "user_authored",
          "assistant_proposal",
          "assistant_inference",
          "tool_verified",
          "external_source"
        ]),
        sensitivity: z.enum([
          "normal",
          "sensitive",
          "restricted"
        ]).optional(),
        source_ref: z.string().min(1).max(1000).optional(),
        signal_types: z.array(
          z.string().min(1).max(200)
            .regex(/^[A-Za-z0-9._:-]+$/)
        ).max(16).optional(),
        details: z.record(z.string(), z.unknown()).optional(),
        knowledge: captureKnowledgeSchema.optional()
      }).strict(),
      outputSchema: safeReview ? z.object({ duplicate: z.boolean(), event: z.object({ event_id: z.string(), status: z.string(), evidence_basis: z.string(), sensitivity: z.enum(['normal','sensitive','restricted']) }).strict(),
        knowledge:z.object({knowledge_id:z.string(),status:z.string(),version:z.number().int().min(1),action:z.enum(['created','updated','source_added','existing'])}).strict().nullable() }).strict() : undefined,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    get_daily_review_batch: {
      title: "Get Daily Review Batch",
      description:
        "Read the oldest pending Events for the retained historical compatibility service. Monitoring targets are read-only and outside addition scope. This does not mutate state.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).optional()
      }).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    get_related_context: {
      title: "Get Related Context",
      description:
        "Read bounded Personal Context records related to an explicit historical Daily Review Event set. Use only Event IDs returned by get_daily_review_batch.",
      inputSchema: z.object({
        event_ids: z.array(z.string().min(3).max(200)).min(1).max(50),
        limit: z.number().int().min(1).max(50).optional()
      }).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    commit_review_bundle: {
      title: "Commit Daily Review Bundle",
      description:
        "Commit one validated, bounded and replay-safe Daily Intelligence result for an exact source batch. This can create or update long-term Personal Context state, so use only after reviewing the batch and related context.",
      inputSchema: reviewBundleSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    record_inspection_event: {
      title:'Record Inspection Execution State',
      description:'Append bounded operational telemetry only: started or reported failure. no_due is accepted only when the server finds no remaining focal work. Does not change Knowledge, relationships or receipts and cannot claim successful semantic review. Reuse request_id and exact input. Stops and safety rejections must not be bypassed.',
      inputSchema:z.object({request_id:z.string().min(3).max(200).regex(/^[A-Za-z0-9._:-]+$/),status:z.enum(['started','failed','no_due']),failure_code:z.string().regex(/^[A-Za-z0-9_:-]{1,100}$/).optional()}).strict(),
      outputSchema:z.object({ok:z.boolean(),duplicate:z.boolean()}).strict(),
      annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}
    },
    get_daily_review_packet: {
      title:'Read Daily Review Packet',
      description:'Read at most five pending Events, task_creation eligibility, bounded related context, server review_identity and a principal-bound context_snapshot_id. For the Daily batch loop, set include_reporting=false to omit reporting counts and monitoring. Read those once with get_daily_review_result after saving. No claims or request state are saved. Reduce context_limit before review if the 64 KiB response budget is exceeded. Connection review is independent.',
      inputSchema:reviewPacketSchema,
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}
    },
    get_daily_review_result: {
      title:'Read Daily Review Result',
      description:'Read a committed result with request_id and optional run_id, or aggregate up to six original request_ids for this execution. For the final Daily report, use request_ids with include_reporting=true to also read current intake and owner judgment counts, plus separate read-only Task monitoring. Summary counts persisted unique runs without replay inflation. Missing or foreign results give found=false and summary=null. Read-only and principal-bound. found=false never authorizes resend.',
      inputSchema:reviewResultSchema,
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}
    },
    get_knowledge_connection_review: {
      title:'Read Knowledge Connection Review',
      description:'Independently read up to three due Knowledge focals and five candidate neighbors each, evidence, review_id and complete request_id. No state is saved. Only propose a relation when its meaning and evidence matter independently of shared spelling, category or alias; do not create all pairwise links for a shared subject. Follow returned daily_limit, remaining_today and execution_batch_limit across fresh packets. Use empty decisions when no focals; commit rechecks no_due versus daily_limit_reached.',
      inputSchema:z.object({}).strict(),
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}
    },
    record_inspection_action: {
      title:'Acknowledge Inspection Issue',description:'Owner-only acknowledgement or concise follow-up note with expected_version. Acknowledgement does not resolve a condition. Only server observation can resolve it. Never store transcripts or secrets.',
      inputSchema:z.object({request_id:z.string().min(3).max(200),issue_id:z.string().min(3).max(200),expected_version:z.number().int().min(1),action:z.enum(['acknowledge','note']),note:z.string().trim().min(1).max(800)}).strict(),
      outputSchema:z.object({ok:z.boolean(),duplicate:z.boolean()}).strict(),
      annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}
    },
    get_system_health: {
      title: "Get Personal Context Health",
      description:
        "Read Personal Context database health, schema/runtime version and bounded component status. This tool does not modify state.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    }
  };
}

// Metadata is fixed for a release. Build both bounded profiles at startup;
// env, actor, database, diagnostics and SDK sessions remain request-local.
const toolProfiles = [false, true].map(safeReview => {
  const definitions = toolDefinitions(safeReview);
  for (const config of Object.values(definitions)) {
    config.inputSchema = prepareMcpSchema(config.inputSchema, 'input');
    config.outputSchema = prepareMcpSchema(config.outputSchema, 'output');
  }
  return definitions;
});
for (const schema of [dailyReviewSchema, connectionReviewSchema, reviseSchema, transitionSchema]) prepareMcpSchema(schema, 'input');
prepareMcpSchema(writeOutputSchema, 'output');
prepareMcpSchema(museCaptureSchema, 'input');

export function createPersonalContextMcpServer(env, actor = "mcp", diagnostics = null) {
  const safeReview = env.MCP_SAFE_REVIEW_ENABLED === 'true';
  const muse = actor === 'access-muse';
  const definitions = toolProfiles[Number(safeReview)];
  const server = new McpServer(
    {
      name: "personal-context-vnext",
      version: env.APP_VERSION ?? "dev"
    },
    {
      instructions: muse
        ? 'Read bounded context and health. If capture is available, submit only an individually owner-approved semantic candidate or unresolved conflict. Preserve AI evidence, read the returned Knowledge by ID and match the saved source. Stop on failure or uncertainty without automatic resend or alternate write.'
        : safeReview
        ? 'Use capture_context_event to save Knowledge immediately with evidence and uncertainty. Read it using get_context_packet target_type=knowledge. Pending Events are daily enrichment, not unsaved Knowledge. Daily review uses get_daily_review_packet then commit_daily_review with explicit typed additions and exactly one outcome per Event. Copy returned review_identity and context snapshot. The commit validates and saves all rows and receipts atomically. Stop on any write rejection without automatic resubmission or alternate write. Read get_daily_review_result to check an uncertain commit. After successful intake, including empty days, use get_knowledge_connection_review then commit_knowledge_connection_review, with empty decisions for zero focals. Repeat fresh connection packets within the returned execution_batch_limit and remaining_today, stopping on no_due or any failure. Connection warnings never undo saved Event receipts. Retrieval only selects candidates. Existing-state changes are outside scheduled review. Preserve evidence, sensitivity and unconfirmed proposals. Read get_inspection_status for independent warnings.'
        :
        "Personal Context exposes semantic capture plus a bounded daily-review workflow. During normal conversation, use capture_context_event only for reusable semantic events and never raw conversation text. For Daily Intelligence, call get_daily_review_batch first, then get_related_context for the returned event IDs, then commit_review_bundle only after semantic review. Do not invent source IDs or use evidence outside the current batch. get_system_health is read-only diagnostics."
    }
  );
  const registerTool = (name, config, callback) => {
    const inputSchema = prepareMcpSchema(config.inputSchema, 'input');
    const outputSchema = prepareMcpSchema(config.outputSchema, 'output');
    return server.registerTool(name, {
      ...config,
      inputSchema: diagnostics?.schema(inputSchema, name, 'sdk_input') ?? inputSchema,
      outputSchema: diagnostics?.schema(outputSchema, name, 'sdk_output') ?? outputSchema
    }, (input, context) => diagnostics ? diagnostics.invoke(name, callback, input, context) : callback(input, context));
  };

  const registerContext = () => {
    const expand=relatedKnowledgeEnabled(env,actor),memory=memoryReviewEnabled(env,actor),temporal=temporalRecallEnabled(env,actor),scoped=scopedRelationEnabled(env,actor),duplicate=duplicateReviewEnabled(env,actor);
    const config=definitions.get_context_packet;
    return registerTool('get_context_packet',{...config,inputSchema:contextProfile({expand,memory,temporal,scoped,duplicate})},
      input => toolResult(async()=>({packet:await getContextPacket(env.DB,input,{wipLimit:env.COGNITIVE_WIP_LIMIT,lexicalRecallEnabled:env.CONTEXT_LEXICAL_RECALL_ENABLED==='true',relatedKnowledgeEnabled:expand,memoryReviewEnabled:memory,temporalRecallEnabled:temporal,scopedRelationEnabled:scoped,duplicateReviewEnabled:duplicate})})));

  };
  const registerHealth = () => registerTool('get_system_health', definitions.get_system_health,
    () => toolResult(async () => {
      const health = await systemHealth(env);
      const readiness = await systemReadiness(env, health);
      return {health, readiness,
        components: health.ok ? readiness.components : await listComponentStatuses(env.DB)};
    }));
  const registerCapture = config => registerTool('capture_context_event', config,
    input => toolResult(() => withMcpMutationHealth(env, 'capture_context_event', async () => {
      if (!muse && input.capture_id.trim().startsWith('muse:')) {
        throw new DomainError('validation_error', 'Muse capture identity requires Muse Access', 422);
      }
      if (input.knowledge?.replaces && !actor.startsWith('access:')) {
        throw new DomainError('delegated_route_forbidden', 'Delegated capture cannot replace existing Knowledge', 403);
      }
      const result = await captureContextEvent(env.DB, input, actor);
      if (!safeReview) return result;
      const { event_id, status, evidence_basis, sensitivity } = result.event;
      return { duplicate: result.duplicate, event: { event_id, status, evidence_basis, sensitivity }, knowledge:result.knowledge };
    })));

  if (muse) {
    if (contextEnabled(env)) {
      registerContext();
      if (safeReview && env.MUSE_CAPTURE_ENABLED === 'true') {
        registerCapture({
          ...definitions.capture_context_event,
          title: 'Capture a Muse Knowledge Candidate',
          description: 'Save one owner-approved semantic summary with AI evidence. Require candidate, or needs_review with an observed conflicts_with ID. Never send transcripts or secrets. Preserve the capture ID and input. Read back Knowledge by ID and compare source evidence. Stop on failure without automatic retry.',
          inputSchema: museCaptureSchema
        });
      }
    }
    registerHealth();
    return server;
  }

  if (contextEnabled(env)) {
    registerContext();
    registerTool('save_resume_capsule', definitions.save_resume_capsule, async input => toolResult(async () => await withMcpMutationHealth(env, 'save_resume_capsule', async () => {
      const result=await saveResumeCapsule(env.DB,input,actor);
      if(!safeReview)return result;
      const {request_id,version,evidence_basis,sensitivity,updated_at}=result.capsule;
      return {saved:result.saved,duplicate:result.duplicate,capsule:{request_id,version,evidence_basis,sensitivity,updated_at}};
    })));
  }

  registerTool('get_inspection_status', definitions.get_inspection_status,input=>toolResult(async()=>({
    inspection:input.summary_only ? await getInspectionSummary(env.DB) : await getInspectionStatus(env.DB,input)
  })));

  registerCapture({ ...definitions.capture_context_event,
    annotations:{...definitions.capture_context_event.annotations,destructiveHint:actor.startsWith('access:')} });

  if (!safeReview) registerTool(
    "get_daily_review_batch",
    definitions.get_daily_review_batch,
    async ({ limit }) => toolResult(async () => ({
      monitoring: env.WORK_ITEMS_ENABLED==='true'?await getTaskMonitoringTargets(env.DB):{enabled:false,total:0,has_more:false,items:[]},
      batch: await getDailyReviewBatch(env.DB, { limit })
    }),{db:env.DB,actor,tool:'get_daily_review_batch'})
  );

  if (!safeReview) registerTool(
    "get_related_context",
    definitions.get_related_context,
    async (input) => toolResult(async () => ({
      context: await getRelatedContext(env.DB, input, { contextSupport: contextEnabled(env) })
    }),{db:env.DB,actor,tool:'get_related_context'})
  );

  if (!safeReview) registerTool(
    "commit_review_bundle",
    definitions.commit_review_bundle,
    async (input) => toolResult(async () => (
      await withMcpMutationHealth(
        env,
        "commit_review_bundle",
        () => commitReviewBundle(
          env.DB,
          input,
          actor
        )
      )
    ))
  );

  if (safeReview) {
    registerTool('record_inspection_event',definitions.record_inspection_event,input=>toolResult(async()=>{
      const result=await recordInspectionEvent(env.DB,input,actor,undefined,async()=>!(await getKnowledgeConnectionReview(env.DB,actor,undefined,env)).focals.length);
      await refreshInspectionMonitor(env.DB);return result;
    }));
    const registerWrite = (name,title,description,inputSchema,action,destructiveHint=false) => registerTool(name, {
      title,description,inputSchema,outputSchema:writeOutputSchema,
      annotations:{readOnlyHint:false,destructiveHint,openWorldHint:false,idempotentHint:true}
    }, input => toolResult(() => withMcpMutationHealth(env,name,() => action(input)),
      name.startsWith('commit_') ? {db:env.DB,actor,tool:name} : null));
    const readMonitoring = () => env.WORK_ITEMS_ENABLED==='true'
      ? getTaskMonitoringTargets(env.DB) : {enabled:false,total:0,has_more:false,items:[]};
    registerTool('get_daily_review_packet', definitions.get_daily_review_packet, input=>toolResult(async()=>{
      const packet = await getDailyReviewPacket(env.DB,input,actor,{contextSupport:contextEnabled(env)});
      return input.include_reporting === false ? {packet} : {packet,monitoring:await readMonitoring()};
    }));
    registerTool('get_daily_review_result', definitions.get_daily_review_result, input=>toolResult(async()=>{
      const result = await getDailyReviewResult(env.DB,input,actor);
      return result.reporting ? {...result,monitoring:await readMonitoring()} : result;
    }));
    registerTool('get_knowledge_connection_review', definitions.get_knowledge_connection_review, ()=>toolResult(async()=>{const {scope,...review}=await getKnowledgeConnectionReview(env.DB,actor,undefined,env);return {review};}));
    registerWrite('commit_daily_review','Save Daily Review',
      'Atomically save at most 20 typed additions and one immutable outcome per Event in the exact packet (up to five Events). Supply request_id from commit_request_id, run_id, batch_id, batch_version and context_snapshot_id unchanged. Empty batch requires additions:[] and outcomes:[]. Check Task eligibility only when considering an actual unfinished user request; omit ineligible Tasks and their dependent additions. Task ineligibility alone does not defer an Event. If saved Knowledge needs no further action, use processed/no_entity_required; valid enrichment uses processed/applied. Preserve candidate uncertainty. Use needs_review/deferred for important unresolved meaning conflicts or owner choices. Cannot rewrite existing meaning. Validates evidence, scope, sensitivity, identities and the combined 64 KiB payload before saving. On rejection or timeout stop; do not automatically resend or bypass with another ID/tool. Result separates Event receipts from newly applied records; duplicates add zero.',
      dailyReviewSchema,input=>commitDailyReview(env.DB,input,actor,{contextSupport:contextEnabled(env)}));
    registerWrite('commit_knowledge_connection_review','Review Knowledge Connections',
      'Append one daily connection review for every returned focal (up to three per transaction, five neighbors each). Copy request_id/review_id unchanged. Share the server daily_limit across clients; repeat fresh packets up to execution_batch_limit, stopping on remaining_today=0, no_due or failure. Semantic inference stays candidate with retained provenance. No existing meaning or rejected/archived link changes. Stop on rejection/timeout without automatic resend; inspect the original result for explicit recovery.',
      connectionReviewSchema,input=>commitKnowledgeConnectionReview(env.DB,input,actor,undefined,env));
    // Narrow delegated/scheduled credentials never advertise owner edit tools.
    if (actor.startsWith('access:')) {
      for(const [name,title,schema,action,readOnly] of [
        ['get_knowledge_connection_maintenance_context','Read Knowledge Maintenance Context',maintenanceContextSchema,getKnowledgeMaintenanceContext,true],
        ['preview_knowledge_connection_maintenance','Preview Temporary Knowledge Maintenance',maintenanceProposalSchema,previewKnowledgeMaintenance,true],
        ['approve_knowledge_connection_maintenance','Approve Temporary Knowledge Maintenance',maintenanceApprovalSchema,approveKnowledgeMaintenance,false],
        ['get_knowledge_connection_maintenance','Read Temporary Knowledge Maintenance',maintenanceReadSchema,getKnowledgeMaintenance,true],
        ['apply_knowledge_connection_maintenance','Apply or Cancel Temporary Knowledge Maintenance',maintenanceApplySchema,applyKnowledgeMaintenance,false]
      ])registerTool(name,{title,inputSchema:schema,
        description:'Owner-only maintenance. Context read: inventory pages of 20 or up to 10 explicit IDs with full summaries, projected history, retained links and review tokens; sensitive reads require explicit sensitivity. Compare meanings, conditions, times and counter-evidence outside Workers. Preview and approve one exact expiring plan/hash. Standard: 120 focals/7 days, 30/configured review day. Explicit concentrated mode: 90 focals/plan, 90 total maintenance/configured review day, reviewed tokens for every endpoint. Three per apply. No per-link factual approval: inference stays candidate. Read plan with verify:true to compare saved receipts/relations. Preserve all sources/history/rejected links. Stop on any rejection/unknown save; read original result, never automatically resend or switch writer.',
        annotations:{readOnlyHint:readOnly,destructiveHint:false,idempotentHint:true,openWorldHint:false}},
        input=>toolResult(()=>readOnly?action(env.DB,input,actor):withMcpMutationHealth(env,name,()=>action(env.DB,input,actor))));
      registerTool('record_inspection_action',definitions.record_inspection_action,input=>toolResult(()=>recordInspectionAction(env.DB,input,actor)));
      registerWrite('revise_knowledge_record','Revise One Knowledge Record',
        'Owner-only explicit change to one non-restricted Knowledge record using current expected_revision and explicit user evidence. Outside scheduled Daily Review. Patch permits title, statement and bounded lifecycle status only; no deletion, ownership change, merge, split or supersession.',
        reviseSchema,input=>explicitMutation(env.DB,input,actor,'knowledge'),true);
      registerWrite('transition_task_state','Transition One Task',
        'Owner-only explicit transition of one non-restricted Task through its existing state machine, with expected_revision, expected_status and explicit user evidence. Outside scheduled Daily Review; no arbitrary patch or implicit completion.',
        transitionSchema,input=>explicitMutation(env.DB,input,actor,'task'),true);
    }
  }

  registerHealth();

  return server;
}

export async function handleMcpRequest(request, env, actor, diagnostics = null) {
  const url = new URL(request.url);
  if (!isMcpPath(url.pathname)) return null;
  let parsedBody;
  if (request.method === 'POST') {
    const body = await request.arrayBuffer();
    const bytes = body.byteLength;
    diagnostics?.setBytes(bytes);
    if (bytes > 64 * 1024) {
      diagnostics?.record('pre_sdk', 'error', 'unknown', 'payload_too_large');
      throw new DomainError('payload_too_large','MCP HTTP JSON-RPC body exceeds 64 KiB',413);
    }
    // The SDK's public parsedBody path avoids cloning and reading a valid body
    // again. Leave malformed/empty bodies and declared-length rejection to the
    // same SDK parser and protocol errors as before.
    if (Number(request.headers.get('content-length')) <= 64 * 1024) {
      try { parsedBody = JSON.parse(new TextDecoder().decode(body)); } catch {}
    }
    if (parsedBody === undefined) request = new Request(request, {body});
  }
  diagnostics?.identifyReview(parsedBody);

  const handler = createMcpHandler(
    () => createPersonalContextMcpServer(env, actor, diagnostics),
    { maxRequestBodySize: 64 * 1024, onerror: () => diagnostics?.record('sdk', 'unknown') }
  );

  const response = await handler.fetch(request, {parsedBody});
  if (response.status >= 400) diagnostics?.record('sdk', 'error');
  if (!diagnostics) return response;
  const headers = new Headers(response.headers);
  headers.set('x-request-id', diagnostics.requestId);
  return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
}

async function toolResult(action, failureContext=null) {
  try {
    const result = await action();
    return {
      content: [{
        type: "text",
        text: JSON.stringify(result)
      }],
      structuredContent: result
    };
  } catch (error) {
    if(failureContext) {
      try {
        await recordInspectionFailure(failureContext.db,error?.code??'internal_error',failureContext.actor);
        await refreshInspectionMonitor(failureContext.db);
      }catch(telemetryError){safeLog({event:'inspection_failure_record_unavailable',tool:failureContext.tool});}
    }
    const payload = errorPayload(error);
    return {
      isError: true,
      content: [{
        type: "text",
        text: JSON.stringify(payload)
      }]
    };
  }
}

function errorPayload(error) {
  if (error instanceof DomainError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        status: error.status
      }
    };
  }

  return {
    ok: false,
    error: {
      code: "internal_error",
      message: "Personal Context tool failed",
      status: 500
    }
  };
}


async function withMcpMutationHealth(env, toolName, action) {
  if (emergencyReadOnly(env)) throw new DomainError('emergency_read_only', 'Emergency read-only mode blocks mutations', 503);
  const result = await action();
  // The hourly monitor evaluates saved completion/no-due receipts independently.

  try {
    await recordComponentStatus(env.DB, {
      component: "mcp",
      status: "ok",
      detail: {
        last_successful_mutation_tool: toolName
      }
    });
  } catch (error) {
    safeLog({
      level: "error",
      event: "mcp_health_record_failed",
      tool: toolName,
      error_code: diagnosticCode(error)
    });
  }

  return result;
}

async function refreshInspectionMonitor(db) {
  try { await runInspectionMonitor(db); }
  catch(error){safeLog({event:'inspection_monitor_refresh_failed'});}
}
