import { releaseId, safeLog } from '../system/release.js';

// Unlisted codes stay unknown. Never log an arbitrary error string or message.
const codes = new Set(['validation_error', 'payload_too_large', 'source_identity_conflict',
  'idempotency_conflict', 'write_conflict', 'task_evidence_required', 'insufficient_evidence',
  'insufficient_user_evidence', 'explicit_evidence_required', 'restricted_review',
  'sensitivity_conflict', 'review_batch_conflict', 'context_snapshot_conflict',
  'revision_conflict', 'scope_revision_conflict', 'run_identity_mismatch', 'context_target_forbidden',
  'emergency_read_only', 'd1_free_limit_exceeded', 'access_required',
  'access_config_missing', 'machine_route_forbidden', 'delegated_route_forbidden']);
export const diagnosticCode = error => codes.has(error?.code) ? error.code : 'unknown';

export function mcpDiagnostics(requestId) {
  let outcome = 'unknown', bytes = null;
  let reviewRequestId = null, reviewRunId = null;
  const record = (stage, result, tool = 'unknown', code = 'unknown') => {
    if (result === 'error' && stage !== 'database') outcome = 'error';
    else if (result === 'success' && outcome !== 'error') outcome = 'success';
    safeLog({ event: 'mcp_request', request_id: requestId, tool, stage, result,
      error_code: code, body_bytes: bytes, release_id: releaseId(),
      review_request_id: reviewRequestId, review_run_id: reviewRunId });
  };
  return {
    record,
    requestId,
    get outcome() { return outcome; },
    setBytes(value) { bytes = value; },
    // Correlation only, never authorization. Accept only the opaque generated
    // review identity shape, not arbitrary IDs, arguments or client metadata.
    identifyReview(body) {
      reviewRequestId = null; reviewRunId = null;
      if (body?.method !== 'tools/call') return;
      const {name, arguments: args} = body.params ?? {};
      if (name === 'commit_daily_review' && typeof args?.run_id === 'string' &&
          /^review:\d{4}-\d{2}-\d{2}:[a-f0-9]{16}$/.test(args.run_id) &&
          args.request_id === `${args.run_id}:commit`) {
        reviewRequestId = args.request_id; reviewRunId = args.run_id;
      } else if (name === 'commit_knowledge_connection_review' &&
          typeof args?.request_id === 'string' && /^connections:\d{4}-\d{2}-\d{2}:[a-f0-9]{16}$/.test(args.request_id)) {
        reviewRequestId = args.request_id;
      }
    },
    databaseFailure(error) { record('database', 'error', 'unknown', diagnosticCode(error)); },
    // Standard Schema is the SDK's public validation seam. The SDK still owns
    // parsing, validation errors, protocol negotiation and result projection.
    schema(schema, tool, stage) {
      if (!schema) return schema;
      const standard = schema['~standard'];
      return { '~standard': { ...standard, jsonSchema: standard.jsonSchema,
        validate: async (...args) => {
          try {
            const result = await standard.validate(...args);
            if (result.issues) record(stage, 'error', tool, 'validation_error');
            return result;
          } catch (error) {
            record(stage, 'error', tool);
            throw error;
          }
        }
      } };
    },
    async invoke(tool, callback, args, context) {
      record('handler', 'entered', tool);
      try {
        const result = await callback(args, context);
        let code = 'unknown';
        if (result?.isError) {
          try {
            const payload = JSON.parse(result.content?.[0]?.text);
            code = diagnosticCode(payload.error);
            // Only a failed tool result needs a visible correlation identifier.
            // Success schemas and input/evidence remain unchanged.
            if (payload.error && typeof payload.error === 'object') {
              payload.error.request_id = requestId;
              result.content[0] = {...result.content[0],text:JSON.stringify(payload)};
            }
          } catch {}
        }
        record('handler', result?.isError ? 'error' : 'success', tool, code);
        return result;
      } catch (error) {
        record('handler', 'error', tool, diagnosticCode(error));
        throw error;
      }
    }
  };
}
