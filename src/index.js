import {
  AccessConfigurationError,
  actorForIdentity,
  requireAccess,
  requireRouteScope,
  UnauthorizedError
} from "./auth.js";
import { errorResponse, jsonResponse, requestIdFor } from "./http.js";
import { handleDomainApi } from "./domain/api.js";
import { DomainError } from "./domain/errors.js";
import { handleResilienceApi } from "./resilience/api.js";
import { handleDailyReviewApi } from "./daily-review/api.js";
import { handleDashboardApi } from "./dashboard/api.js";
import { handleMcpRequest } from "./mcp/server.js";
import { isMcpPath } from "./mcp/paths.js";
import { mcpDiagnostics, diagnosticCode } from './mcp/diagnostics.js';
import { releaseId, safeLog } from './system/release.js';
import { handleContextApi } from "./context/api.js";
import { emergencyReadOnly, guardedDatabase } from './runtime/cost-guard.js';
import { runGuardedCron } from './runtime/cron-guard.js';
import {
  readSchemaVersion,
  runWriteProbe,
  systemHealth,
  systemReadiness
} from "./system/health.js";

async function routeApi(request, env, ctx, requestId, diagnostics) {
  const identity = await requireAccess(request, ctx, env);
  const url = new URL(request.url);
  const path = url.pathname;

  requireRouteScope(identity, path);
  const actor = actorForIdentity(identity);

  if (emergencyReadOnly(env) && request.method !== 'GET' && request.method !== 'HEAD' && !isMcpPath(path)) {
    throw new DomainError('emergency_read_only', 'Emergency read-only mode blocks mutations', 503);
  }

  if (request.method === "GET" && (path === "/health" || path === "/api/v1/system/health")) {
    const health = await systemHealth(env);
    return jsonResponse(
      { ...health, request_id: requestId },
      { status: health.ok ? 200 : 503 }
    );
  }

  if (
    request.method === "GET" &&
    (path === "/ready" || path === "/api/v1/system/readiness")
  ) {
    const readiness = await systemReadiness(env);
    return jsonResponse(
      { ...readiness, request_id: requestId },
      { status: readiness.ready ? 200 : 503 }
    );
  }

  if (request.method === "GET" && (path === "/version" || path === "/api/v1/system/version")) {
    return jsonResponse({
      ok: true,
      service: "personal-context-vnext",
      environment: env.APP_ENV ?? "development",
      version: env.APP_VERSION ?? "dev",
      release_id: releaseId(),
      schema_version: await readSchemaVersion(env.DB),
      request_id: requestId
    });
  }

  if (request.method === "POST" && path === "/api/v1/system/write-probe") {
    const probeId = `probe:${crypto.randomUUID()}`;
    await runWriteProbe(env.DB, probeId);
    return jsonResponse({
      ok: true,
      write_verified: true,
      request_id: requestId
    });
  }

  const mcpResponse = await handleMcpRequest(request, env, actor, diagnostics);
  if (mcpResponse) return mcpResponse;

  const contextResponse = await handleContextApi(request, env, requestId, actor);
  if (contextResponse) return contextResponse;

  const dailyReviewResponse = await handleDailyReviewApi(
    request,
    env,
    requestId,
    actor
  );
  if (dailyReviewResponse) return dailyReviewResponse;

  const resilienceResponse = await handleResilienceApi(request, env, requestId);
  if (resilienceResponse) return resilienceResponse;

  const dashboardResponse = await handleDashboardApi(request, env, requestId, actor);
  if (dashboardResponse) return dashboardResponse;

  const domainResponse = await handleDomainApi(request, env, requestId, actor);
  if (domainResponse) return domainResponse;

  if (path.startsWith("/api/")) {
    return errorResponse({
      requestId,
      status: 404,
      code: "route_not_found",
      message: "API route not found"
    });
  }

  return env.ASSETS.fetch(request);
}

export default {
  async scheduled(controller,env,ctx) {
    const at=new Date(controller.scheduledTime).toISOString();
    ctx.waitUntil(runGuardedCron(env, at));
  },
  async fetch(request, env, ctx) {
    const requestId = requestIdFor(request);
    const started = Date.now();
    let statusCode = 500;
    const path = new URL(request.url).pathname;
    const mcp = isMcpPath(path);
    const diagnostics = mcp ? mcpDiagnostics(requestId) : null;
    diagnostics?.record('http', 'received');

    try {
      const response = await routeApi(request, { ...env, DB: guardedDatabase(env.DB, {
        readOnly: emergencyReadOnly(env), onError: error => diagnostics?.databaseFailure(error)
      }) }, ctx, requestId, diagnostics);
      statusCode = response.status;
      return response;
    } catch (error) {
      diagnostics?.record(error instanceof UnauthorizedError || error instanceof AccessConfigurationError ? 'access' : 'unknown',
        'error', 'unknown', diagnosticCode(error));
      if (
        error instanceof UnauthorizedError ||
        error instanceof AccessConfigurationError ||
        error instanceof DomainError ||
        (
          ["machine_route_forbidden", "delegated_route_forbidden"].includes(error?.code) &&
          error?.status === 403
        )
      ) {
        statusCode = error.status;
        return errorResponse({
          requestId,
          status: error.status,
          code: error.code,
          message: error.message
        });
      }

      safeLog({
        level: "error",
        event: "request_failed",
        request_id: requestId,
        method: request.method,
        path: new URL(request.url).pathname,
        release_id: releaseId()
      });

      return errorResponse({
        requestId,
        status: 500,
        code: "internal_error",
        message: "Internal server error"
      });
    } finally {
      if (mcp || path.startsWith('/api/v1/context/') || path.startsWith('/api/v1/daily-review/')) {
        safeLog({ event: 'bounded_request', request_id: requestId,
          route: mcp ? 'mcp' : path.startsWith('/api/v1/context/') ? 'context' : 'daily_review',
          method: request.method, status: statusCode, duration_ms: Date.now() - started,
          release_id: releaseId(), ...(diagnostics ? { result: diagnostics.outcome } : {}) });
      }
    }
  }
};

export {
  dbHealth,
  readSchemaVersion,
  runWriteProbe,
  systemHealth,
  systemReadiness
} from "./system/health.js";
