import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestHarness } from "wrangler";
import {
  Client,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client";

import workerModule from "../src/index.js";

const server = createTestHarness({
  workers: [{ configPath: "./wrangler.jsonc" }]
});

let worker;
let env;

before(async () => {
  await server.listen();
  worker = server.getWorker();
  await worker.applyD1Migrations("DB");
  env = await worker.getEnv();
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM daily_review_claims"),
    env.DB.prepare("DELETE FROM daily_review_operations"),
    env.DB.prepare("DELETE FROM daily_review_sources"),
    env.DB.prepare("DELETE FROM daily_review_commits"),
    env.DB.prepare("DELETE FROM review_runs"),
    env.DB.prepare("DELETE FROM insight_sources"),
    env.DB.prepare("DELETE FROM insights"),
    env.DB.prepare("DELETE FROM knowledge_revisions"),
    env.DB.prepare("DELETE FROM knowledge_sources"),
    env.DB.prepare("DELETE FROM relations"),
    env.DB.prepare("DELETE FROM tasks"),
    env.DB.prepare("DELETE FROM knowledge"),
    env.DB.prepare("DELETE FROM events")
  ]);
});

after(async () => {
  await server.close();
});

async function mcpClient(overrides = null) {
  const client = new Client(
    { name: "personal-context-test-client", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } }
  );

  const transport = new StreamableHTTPClientTransport(
    new URL("https://personal-context.test/mcp"),
    {
      // Exercise the retained compatibility surface; safe surface has its own E2E suite.
      fetch: async (input, init) => workerModule.fetch(new Request(input, init), { ...env, MCP_SAFE_REVIEW_ENABLED:'false', ...overrides }, { access: { getIdentity: async () => ({ email: 'owner@test.invalid' }) } })
    }
  );

  await client.connect(transport);
  return client;
}

async function createEvent(id, evidence = "user_explicit") {
  const response = await worker.fetch("/api/v1/events", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      event_id: id,
      source_type: "mcp_test",
      source_key: id,
      occurred_at: "2026-10-01T00:00:00.000Z",
      captured_at: "2026-10-01T00:00:00.000Z",
      summary: "MCP integration test event",
      payload: { fixture: true },
      evidence_basis: evidence,
      sensitivity: "normal",
      status: "pending"
    })
  });
  assert.equal(response.status, 201);
}

function structured(result) {
  assert.equal(typeof result, "object");
  return result.structuredContent;
}

function errorBody(result) {
  assert.equal(result.isError, true);
  const text = result.content?.find((item) => item.type === "text")?.text;
  assert.equal(typeof text, "string");
  return JSON.parse(text);
}

test('disabled context preserves core capture and exposes shared inspection diagnostics', async () => {
  const client = await mcpClient({ COGNITIVE_SUPPORT_ENABLED: 'false' });
  try {
    const tools = (await client.listTools()).tools.map(tool => tool.name).sort();
    assert.deepEqual(tools, ['capture_context_event', 'commit_review_bundle', 'get_daily_review_batch', 'get_inspection_status', 'get_related_context', 'get_system_health']);
    const captured = await client.callTool({ name: 'capture_context_event', arguments: { capture_id: 'capture:disabled-context', summary: 'Core is still available', evidence_basis: 'user_explicit' } });
    assert.equal(captured.isError, undefined);
    assert.equal(captured.structuredContent.event.status, 'pending');
  } finally { await client.close(); }
});

test("MCP advertises the five core tools and two enabled context tools", async () => {
  const client = await mcpClient();
  try {
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();

    assert.deepEqual(names, [
      "capture_context_event",
      "commit_review_bundle",
      "get_context_packet",
      "get_daily_review_batch",
      "get_inspection_status",
      "get_related_context",
      "get_system_health",
      "save_resume_capsule"
    ]);

    const byName = Object.fromEntries(
      listed.tools.map((tool) => [tool.name, tool])
    );

    assert.equal(
      byName.get_daily_review_batch.annotations?.readOnlyHint,
      true
    );
    assert.equal(
      byName.get_related_context.annotations?.readOnlyHint,
      true
    );
    assert.equal(
      byName.get_system_health.annotations?.readOnlyHint,
      true
    );

    assert.equal(
      byName.capture_context_event.annotations?.readOnlyHint,
      false
    );
    assert.equal(
      byName.capture_context_event.annotations?.destructiveHint,
      true
    );
    assert.equal(
      byName.capture_context_event.annotations?.idempotentHint,
      true
    );

    assert.equal(
      byName.commit_review_bundle.annotations?.readOnlyHint,
      false
    );
    assert.equal(
      byName.commit_review_bundle.annotations?.destructiveHint,
      true
    );
    assert.equal(
      byName.commit_review_bundle.annotations?.idempotentHint,
      true
    );

    assert.equal(names.some((name) => /sql|delete|crud/i.test(name)), false);
  } finally {
    await client.close();
  }
});


test("MCP semantic capture feeds the pending review stream and is retry-safe", async () => {
  const client = await mcpClient();
  try {
    const input = {
      capture_id: "capture:mcp:semantic-one",
      occurred_at: "2026-10-01T03:00:00+09:00",
      summary: "User explicitly chose the new Personal Context architecture.",
      evidence_basis: "user_explicit",
      sensitivity: "normal",
      source_ref: "conversation:test",
      signal_types: ["decision", "project_state"],
      details: {
        project: "personal-context",
        decision: "use-vnext"
      }
    };

    const first = await client.callTool({
      name: "capture_context_event",
      arguments: input
    });
    assert.notEqual(first.isError, true);
    assert.equal(structured(first).duplicate, false);
    assert.equal(structured(first).event.status, "pending");
    assert.equal(
      structured(first).event.source_type,
      "chatgpt_conversation"
    );
    assert.equal(
      structured(first).event.source_key,
      "capture:mcp:semantic-one"
    );

    const mcpHealth = await env.DB.prepare(
      "SELECT status FROM system_component_status WHERE component = 'mcp'"
    ).first();
    assert.equal(mcpHealth.status, "ok");

    const replay = await client.callTool({
      name: "capture_context_event",
      arguments: input
    });
    assert.notEqual(replay.isError, true);
    assert.equal(structured(replay).duplicate, true);
    assert.equal(
      structured(replay).event.event_id,
      structured(first).event.event_id
    );

    const batchResult = await client.callTool({
      name: "get_daily_review_batch",
      arguments: { limit: 10 }
    });
    assert.notEqual(batchResult.isError, true);
    const batch = structured(batchResult).batch;
    assert.equal(batch.event_count, 1);
    assert.equal(
      batch.events[0].source_key,
      "capture:mcp:semantic-one"
    );

    const conflict = await client.callTool({
      name: "capture_context_event",
      arguments: {
        ...input,
        summary: "Changed semantic content under the same capture identity."
      }
    });
    const conflictBody = errorBody(conflict);
    assert.equal(conflictBody.error.code, "source_identity_conflict");
    assert.equal(conflictBody.error.status, 409);
  } finally {
    await client.close();
  }
});

test("MCP semantic capture rejects raw conversation or hidden-reasoning payloads", async () => {
  const client = await mcpClient();
  try {
    const result = await client.callTool({
      name: "capture_context_event",
      arguments: {
        capture_id: "capture:mcp:raw-rejected",
        summary: "A concise semantic summary.",
        evidence_basis: "user_explicit",
        details: {
          nested: {
            raw_transcript: "This must never be stored."
          }
        }
      }
    });

    const body = errorBody(result);
    assert.equal(
      body.error.code,
      "capture_raw_conversation_forbidden"
    );
    assert.equal(body.error.status, 422);

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM events"
    ).first();
    assert.equal(Number(count.count), 0);
  } finally {
    await client.close();
  }
});


test("MCP semantic capture rejects transcript-shaped keys and oversized detail strings", async () => {
  const client = await mcpClient();
  try {
    const history = await client.callTool({
      name: "capture_context_event",
      arguments: {
        capture_id: "capture:mcp:history-rejected",
        summary: "Concise semantic summary.",
        evidence_basis: "user_explicit",
        details: {
          nested: {
            chat_history: "verbatim text"
          }
        }
      }
    });
    let body = errorBody(history);
    assert.equal(
      body.error.code,
      "capture_raw_conversation_forbidden"
    );
    assert.equal(body.error.status, 422);

    const oversized = await client.callTool({
      name: "capture_context_event",
      arguments: {
        capture_id: "capture:mcp:detail-too-long",
        summary: "Concise semantic summary.",
        evidence_basis: "user_explicit",
        details: {
          note: "x".repeat(1001)
        }
      }
    });
    body = errorBody(oversized);
    assert.equal(body.error.code, "validation_error");
    assert.equal(body.error.status, 400);

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM events"
    ).first();
    assert.equal(Number(count.count), 0);
  } finally {
    await client.close();
  }
});

test("MCP get_system_health reads D1 and component state without mutation", async t => {
  const queries = [];
  let unavailable = false;
  const db = {
    prepare(sql) {
      queries.push(sql);
      assert.match(sql, /^\s*(SELECT|WITH)\b/i);
      if (unavailable && sql === 'SELECT 1 AS ok') {
        return {first: async () => { throw new Error('Fixture database unavailable'); }};
      }
      return env.DB.prepare(sql);
    },
    batch: statements => env.DB.batch(statements)
  };
  const client = await mcpClient({DB: db});
  try {
    const result = await client.callTool({
      name: "get_system_health",
      arguments: {}
    });

    assert.notEqual(result.isError, true);
    const body = structured(result);
    assert.equal(body.health.ok, true);
    assert.equal(body.health.service, "personal-context-vnext");
    assert.equal(typeof body.health.schema_version, "string");
    assert.equal(typeof body.readiness.ready, "boolean");
    assert.ok(Array.isArray(body.readiness.reasons));
    assert.ok(Array.isArray(body.components));
    assert.deepEqual(body.components, body.readiness.components);
    for (const pattern of [/^SELECT 1 AS ok$/, /FROM system_meta/, /FROM cron_job_state/, /^SELECT \* FROM system_component_status/]) {
      assert.equal(queries.filter(sql => pattern.test(sql)).length, 1, pattern.toString());
    }
    t.diagnostic(`health_query_count=${queries.length}`);

    // A later invocation must observe an outage rather than reuse the prior
    // successful health result. Component diagnostics keep their prior fallback.
    queries.length = 0;
    unavailable = true;
    const failed = structured(await client.callTool({name:'get_system_health',arguments:{}}));
    assert.equal(failed.health.ok, false);
    assert.equal(failed.readiness.ready, false);
    assert.deepEqual(failed.readiness.reasons, ['d1_unhealthy']);
    assert.ok(failed.components.length > 0);
    assert.equal(queries.filter(sql => sql === 'SELECT 1 AS ok').length, 1);
    assert.equal(queries.some(sql => /FROM system_meta|FROM cron_job_state/.test(sql)), false);

    unavailable = false;
    assert.equal(structured(await client.callTool({name:'get_system_health',arguments:{}})).health.ok, true);

    const runCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM review_runs"
    ).first();
    assert.equal(Number(runCount.count), 0);
  } finally {
    await client.close();
  }
});

test("MCP Daily Review read -> context -> bounded write -> replay is end-to-end idempotent", async () => {
  await createEvent("event:mcp:one");

  const client = await mcpClient();
  try {
    const batchResult = await client.callTool({
      name: "get_daily_review_batch",
      arguments: { limit: 10 }
    });
    assert.notEqual(batchResult.isError, true);

    const batch = structured(batchResult).batch;
    assert.equal(batch.event_count, 1);
    assert.equal(batch.events[0].event_id, "event:mcp:one");

    const contextResult = await client.callTool({
      name: "get_related_context",
      arguments: {
        event_ids: ["event:mcp:one"],
        limit: 10
      }
    });
    assert.notEqual(contextResult.isError, true);
    assert.equal(
      structured(contextResult).context.source_events[0].event_id,
      "event:mcp:one"
    );

    const bundle = {
      run_id: "review:mcp:success",
      mode: "normal",
      model: "other-provider/future-mcp-runtime",
      scheduled_for: "2026-10-01T09:00:00+09:00",
      batch_id: batch.batch_id,
      source_event_ids: ["event:mcp:one"],
      operations: [],
      outcomes: [{
        event_id: "event:mcp:one",
        status: "processed"
      }]
    };

    const committed = await client.callTool({
      name: "commit_review_bundle",
      arguments: bundle
    });
    assert.notEqual(committed.isError, true);

    const commitBody = structured(committed);
    assert.equal(commitBody.duplicate, false);
    assert.equal(commitBody.run.status, "success");
    assert.equal(commitBody.run.events_seen, 1);

    const stored = await worker.fetch("/api/v1/events/event%3Amcp%3Aone");
    assert.equal(stored.status, 200);
    assert.equal((await stored.json()).event.status, "processed");

    const replay = await client.callTool({
      name: "commit_review_bundle",
      arguments: bundle
    });
    assert.notEqual(replay.isError, true);
    assert.equal(structured(replay).duplicate, true);

    const runCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM review_runs WHERE run_id = ?1"
    ).bind("review:mcp:success").first();
    assert.equal(Number(runCount.count), 1);
  } finally {
    await client.close();
  }
});

test("MCP returns missing-provenance failures as tool errors and preserves backlog", async () => {
  await createEvent("event:mcp:model-gate");

  const client = await mcpClient();
  try {
    const batchResult = await client.callTool({
      name: "get_daily_review_batch",
      arguments: {}
    });
    const batch = structured(batchResult).batch;

    const failed = await client.callTool({
      name: "commit_review_bundle",
      arguments: {
        run_id: "review:mcp:model-gate",
        mode: "normal",
        batch_id: batch.batch_id,
        source_event_ids: ["event:mcp:model-gate"],
        operations: [],
        outcomes: [{
          event_id: "event:mcp:model-gate",
          status: "processed"
        }]
      }
    });

    const body = errorBody(failed);
    assert.equal(body.error.code, "validation_error");
    assert.equal(body.error.status, 400);

    const stored = await worker.fetch(
      "/api/v1/events/event%3Amcp%3Amodel-gate"
    );
    assert.equal((await stored.json()).event.status, "pending");

    const runCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM review_runs"
    ).first();
    assert.equal(Number(runCount.count), 0);
  } finally {
    await client.close();
  }
});

test("MCP schema rejects malformed tool input before domain mutation", async () => {
  const client = await mcpClient();
  try {
    const result = await client.callTool({
      name: "get_daily_review_batch",
      arguments: { limit: 999 }
    });

    assert.equal(result.isError, true);

    const runCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM review_runs"
    ).first();
    assert.equal(Number(runCount.count), 0);
  } finally {
    await client.close();
  }
});

test("MCP route stays behind the same fail-closed Access boundary", async () => {
  const response = await workerModule.fetch(
    new Request("https://personal-context.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept": "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list"
      })
    }),
    env,
    {}
  );

  assert.equal(response.status, 401);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, "access_required");
});
