import { jsonResponse } from "../http.js";
import { DomainError } from "../domain/errors.js";
import { readJsonObject } from "../domain/utils.js";
import { contextEnabled } from "../context/service.js";
import {
  commitReviewBundle,
  getDailyReviewBatch,
  getRelatedContext,
  getReviewRun
} from "./service.js";

export async function handleDailyReviewApi(request, env, requestId, actor) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/v1/daily-review")) return null;

  const segments = url.pathname.split("/").filter(Boolean).map(decodeSegment);

  if (
    request.method === "GET" &&
    url.pathname === "/api/v1/daily-review/batch"
  ) {
    return ok({
      batch: await getDailyReviewBatch(env.DB, {
        limit: url.searchParams.get("limit")
      })
    }, requestId);
  }

  if (
    request.method === "POST" &&
    url.pathname === "/api/v1/daily-review/context"
  ) {
    const input = await readJsonObject(request, 128 * 1024);
    return ok({
      context: await getRelatedContext(env.DB, input, { contextSupport: contextEnabled(env) })
    }, requestId);
  }

  if (
    request.method === "POST" &&
    url.pathname === "/api/v1/daily-review/commit"
  ) {
    const input = await readJsonObject(request, 256 * 1024);
    const result = await commitReviewBundle(
      env.DB,
      input,
      actor
    );
    return ok(result, requestId);
  }

  if (
    request.method === "GET" &&
    segments.length === 5 &&
    segments[0] === "api" &&
    segments[1] === "v1" &&
    segments[2] === "daily-review" &&
    segments[3] === "runs"
  ) {
    return ok({
      run: await getReviewRun(env.DB, segments[4])
    }, requestId);
  }

  return null;
}

function ok(payload, requestId) {
  return jsonResponse({
    ok: true,
    ...payload,
    request_id: requestId
  });
}


function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new DomainError("invalid_path", "Path contains invalid encoding", 400);
  }
}
