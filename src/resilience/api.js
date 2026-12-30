import { jsonResponse } from "../http.js";
import { DomainError } from "../domain/errors.js";
import {
  listBackupRuns,
  listComponentStatuses,
  listFailures
} from "./status.js";

export async function handleResilienceApi(request, env, requestId) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/v1/system/")) return null;

  if (request.method !== "GET") return null;

  if (url.pathname === "/api/v1/system/components") {
    return ok({
      components: await listComponentStatuses(env.DB)
    }, requestId);
  }

  if (url.pathname === "/api/v1/system/failures") {
    const unresolved = parseBoolean(url.searchParams.get("unresolved"));
    const limit = parseLimit(url.searchParams.get("limit"), 50, 200);
    return ok({
      failures: await listFailures(env.DB, {
        unresolvedOnly: unresolved,
        limit
      })
    }, requestId);
  }

  if (url.pathname === "/api/v1/system/backups") {
    const limit = parseLimit(url.searchParams.get("limit"), 50, 200);
    return ok({
      backups: await listBackupRuns(env.DB, { limit })
    }, requestId);
  }

  return null;
}

function parseBoolean(value) {
  if (value === null || value === "") return false;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new DomainError(
    "validation_error",
    "unresolved must be true or false",
    400
  );
}

function parseLimit(value, fallback, max) {
  if (value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new DomainError(
      "validation_error",
      `limit must be between 1 and ${max}`,
      400
    );
  }
  return parsed;
}

function ok(payload, requestId) {
  return jsonResponse({
    ok: true,
    ...payload,
    request_id: requestId
  });
}
