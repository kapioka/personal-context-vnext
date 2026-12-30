import { jsonResponse } from "../http.js";
import { DomainError } from "./errors.js";
import {
  getEvent,
  ingestEvent,
  listEvents,
  transitionEvent
} from "./events.js";
import {
  createKnowledge,
  getKnowledge,
  listKnowledge,
  listKnowledgeRevisions,
  updateKnowledge
} from "./knowledge.js";
import {
  createTask,
  getTask,
  listTasks,
  transitionTask
} from "./tasks.js";
import {
  createRelation,
  listRelations
} from "./relations.js";
import {
  createInsight,
  getInsight,
  listInsights
} from "./insights.js";
import { readJsonObject } from "./utils.js";
import { validateSemanticEventContent } from "../capture/service.js";

export async function handleDomainApi(request, env, requestId, actor) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!path.startsWith("/api/v1/")) return null;

  const segments = path.split("/").filter(Boolean).map(decodeSegment);
  if (segments[0] !== "api" || segments[1] !== "v1") return null;

  const resource = segments[2];

  if (resource === "events") {
    return handleEvents(request, env.DB, requestId, url, segments);
  }
  if (resource === "knowledge") {
    return handleKnowledge(request, env.DB, requestId, url, segments, actor);
  }
  if (resource === "tasks") {
    return handleTasks(request, env.DB, requestId, url, segments);
  }
  if (resource === "relations") {
    return handleRelations(request, env.DB, requestId, url, segments);
  }
  if (resource === "insights") {
    return handleInsights(request, env.DB, requestId, url, segments);
  }

  return null;
}

async function handleEvents(request, db, requestId, url, segments) {
  if (segments.length === 3 && request.method === "GET") {
    const events = await listEvents(db, {
      status: url.searchParams.get("status"),
      limit: url.searchParams.get("limit")
    });
    return ok({ events }, requestId);
  }

  if (segments.length === 3 && request.method === "POST") {
    const input = await readJsonObject(request);
    const semantic = validateSemanticEventContent({
      summary: input.summary,
      payload: input.payload
    });
    const result = await ingestEvent(db, {
      ...input,
      summary: semantic.summary,
      payload: semantic.payload
    });
    return ok(result, requestId, result.duplicate ? 200 : 201);
  }

  if (segments.length === 4 && request.method === "GET") {
    const event = await getEvent(db, segments[3]);
    return ok({ event }, requestId);
  }

  if (
    segments.length === 5 &&
    segments[4] === "transition" &&
    request.method === "POST"
  ) {
    const input = await readJsonObject(request);
    const event = await transitionEvent(db, segments[3], input);
    return ok({ event }, requestId);
  }

  return null;
}

async function handleKnowledge(request, db, requestId, url, segments, actor) {
  if (segments.length === 3 && request.method === "GET") {
    const knowledge = await listKnowledge(db, {
      kind: url.searchParams.get("kind"),
      status: url.searchParams.get("status"),
      limit: url.searchParams.get("limit")
    });
    return ok({ knowledge }, requestId);
  }

  if (segments.length === 3 && request.method === "POST") {
    const input = await readJsonObject(request);
    const result = await createKnowledge(db, input, actor);
    return ok(result, requestId, result.duplicate ? 200 : 201);
  }

  if (segments.length === 4 && request.method === "GET") {
    const knowledge = await getKnowledge(db, segments[3]);
    return ok({ knowledge }, requestId);
  }

  if (segments.length === 4 && request.method === "PATCH") {
    const input = await readJsonObject(request);
    const knowledge = await updateKnowledge(db, segments[3], input, actor);
    return ok({ knowledge }, requestId);
  }

  if (
    segments.length === 5 &&
    segments[4] === "revisions" &&
    request.method === "GET"
  ) {
    const revisions = await listKnowledgeRevisions(db, segments[3]);
    return ok({ revisions }, requestId);
  }

  return null;
}

async function handleTasks(request, db, requestId, url, segments) {
  if (segments.length === 3 && request.method === "GET") {
    const tasks = await listTasks(db, {
      status: url.searchParams.get("status"),
      limit: url.searchParams.get("limit")
    });
    return ok({ tasks }, requestId);
  }

  if (segments.length === 3 && request.method === "POST") {
    const input = await readJsonObject(request);
    const result = await createTask(db, input);
    return ok(result, requestId, result.duplicate ? 200 : 201);
  }

  if (segments.length === 4 && request.method === "GET") {
    const task = await getTask(db, segments[3]);
    return ok({ task }, requestId);
  }

  if (
    segments.length === 5 &&
    segments[4] === "transition" &&
    request.method === "POST"
  ) {
    const input = await readJsonObject(request);
    const task = await transitionTask(db, segments[3], input);
    return ok({ task }, requestId);
  }

  return null;
}

async function handleRelations(request, db, requestId, url, segments) {
  if (segments.length === 3 && request.method === "GET") {
    const relations = await listRelations(db, {
      status: url.searchParams.get("status"),
      limit: url.searchParams.get("limit")
    });
    return ok({ relations }, requestId);
  }

  if (segments.length === 3 && request.method === "POST") {
    const input = await readJsonObject(request);
    const result = await createRelation(db, input);
    return ok(result, requestId, result.duplicate ? 200 : 201);
  }

  return null;
}

async function handleInsights(request, db, requestId, url, segments) {
  if (segments.length === 3 && request.method === "GET") {
    const insights = await listInsights(db, {
      type: url.searchParams.get("type"),
      status: url.searchParams.get("status"),
      limit: url.searchParams.get("limit")
    });
    return ok({ insights }, requestId);
  }

  if (segments.length === 3 && request.method === "POST") {
    const input = await readJsonObject(request);
    const result = await createInsight(db, input);
    return ok(result, requestId, result.duplicate ? 200 : 201);
  }

  if (segments.length === 4 && request.method === "GET") {
    const insight = await getInsight(db, segments[3]);
    return ok({ insight }, requestId);
  }

  return null;
}

function ok(payload, requestId, status = 200) {
  return jsonResponse(
    {
      ok: true,
      ...payload,
      request_id: requestId
    },
    { status }
  );
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new DomainError("invalid_path", "Path contains invalid encoding", 400);
  }
}
