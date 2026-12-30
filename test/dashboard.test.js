import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createTestHarness } from "wrangler";

const server = createTestHarness({
  workers: [{ configPath: "./wrangler.jsonc" }]
});

let worker;
let env;
let seeded = false;

before(async () => {
  await server.listen();
  worker = server.getWorker();
  await worker.applyD1Migrations("DB");
  env = await worker.getEnv();
});

after(async () => {
  await server.close();
});

async function api(path, { method = "GET", body } = {}) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await worker.fetch(path, init);
  const payload = await response.json();
  return { response, payload };
}

async function seedDashboard() {
  if (seeded) return;
  seeded = true;

  const events = [
    {
      event_id: "event:dashboard:pending",
      source_type: "test",
      source_key: "dashboard:pending",
      occurred_at: "2026-09-30T01:00:00+09:00",
      captured_at: "2026-09-30T01:01:00+09:00",
      summary: "Pending explicit event",
      payload: { source: "dashboard-test" },
      evidence_basis: "user_explicit",
      status: "pending"
    },
    {
      event_id: "event:dashboard:review",
      source_type: "test",
      source_key: "dashboard:review",
      occurred_at: "2026-09-30T02:00:00+09:00",
      captured_at: "2026-09-30T02:01:00+09:00",
      summary: "Needs review inferred event",
      payload: { source: "dashboard-test" },
      evidence_basis: "assistant_inference",
      status: "needs_review"
    },
    {
      event_id: "event:dashboard:processed",
      source_type: "test",
      source_key: "dashboard:processed",
      occurred_at: "2026-09-30T03:00:00+09:00",
      captured_at: "2026-09-30T03:01:00+09:00",
      summary: "Processed explicit event",
      payload: { source: "dashboard-test" },
      evidence_basis: "user_explicit",
      status: "processed"
    }
  ];

  for (const event of events) {
    const result = await api("/api/v1/events", { method: "POST", body: event });
    assert.equal(result.response.status, 201);
  }

  const activeKnowledge = await api("/api/v1/knowledge", {
    method: "POST",
    body: {
      knowledge_id: "knowledge:dashboard:active",
      kind: "preference",
      title: "Dashboard active preference",
      statement: "An explicit preference used by the Dashboard test.",
      status: "active",
      confidence: "confirmed",
      source_event_ids: ["event:dashboard:pending"]
    }
  });
  assert.equal(activeKnowledge.response.status, 201);

  const reviewKnowledge = await api("/api/v1/knowledge", {
    method: "POST",
    body: {
      knowledge_id: "knowledge:dashboard:review",
      kind: "state",
      title: "Dashboard review state",
      statement: "An inferred state that still needs review.",
      status: "needs_review",
      confidence: "tentative",
      source_event_ids: ["event:dashboard:review"]
    }
  });
  assert.equal(reviewKnowledge.response.status, 201);

  const updatedKnowledge = await api(
    "/api/v1/knowledge/knowledge%3Adashboard%3Aactive",
    {
      method: "PATCH",
      body: {
        expected_version: 1,
        statement: "Updated explicit preference used by the Dashboard test.",
        reason: "dashboard revision fixture"
      }
    }
  );
  assert.equal(updatedKnowledge.response.status, 200);

  const task = await api("/api/v1/tasks", {
    method: "POST",
    body: {
      task_id: "task:dashboard:open",
      title: "Dashboard open task",
      description: "Open task for Dashboard acceptance.",
      status: "open",
      project_key: "personal-context",
      due_at: "2026-10-02T09:00:00+09:00",
      origin_event_id: "event:dashboard:pending"
    }
  });
  assert.equal(task.response.status, 201);

  const insight = await api("/api/v1/insights", {
    method: "POST",
    body: {
      insight_id: "insight:dashboard:candidate",
      type: "connection",
      title: "Dashboard candidate insight",
      statement: "Candidate insight for Dashboard acceptance.",
      status: "candidate",
      confidence: "medium",
      source_event_ids: ["event:dashboard:pending"]
    }
  });
  assert.equal(insight.response.status, 201);

  const relation = await api("/api/v1/relations", {
    method: "POST",
    body: {
      relation_id: "relation:dashboard:knowledge-task",
      source_type: "knowledge",
      source_id: "knowledge:dashboard:active",
      relation_type: "supports_task",
      target_type: "task",
      target_id: "task:dashboard:open",
      basis: "explicit",
      confidence: "confirmed",
      status: "confirmed",
      evidence_event_id: "event:dashboard:pending"
    }
  });
  assert.equal(relation.response.status, 201);

  await env.DB.prepare(
    `INSERT INTO review_runs (
      run_id, scheduled_for, started_at, completed_at, status, model,
      events_seen, knowledge_created, knowledge_updated, tasks_updated,
      relations_created, insights_created, needs_review_count,
      failure_code, created_at, updated_at
    ) VALUES (
      'run:dashboard:failed',
      '2026-09-30T09:00:00.000Z',
      '2026-09-30T09:00:01.000Z',
      '2026-09-30T09:00:10.000Z',
      'failed',
      'gpt-5.6-sol',
      3, 1, 1, 0, 1, 1, 2,
      'mcp_unavailable',
      '2026-09-30T09:00:01.000Z',
      '2026-09-30T09:00:10.000Z'
    )`
  ).run();

  await env.DB.prepare(
    `INSERT INTO system_meta (key, value, updated_at)
     VALUES ('mcp_last_status', 'failed', '2026-09-30T09:00:10.000Z')`
  ).run();
}

test("empty Dashboard distinguishes not-yet-run and not-configured states", async () => {
  const result = await api("/api/v1/dashboard/overview");
  assert.equal(result.response.status, 200);

  const overview = result.payload.overview;
  assert.deepEqual(overview.counts, {
    pending_events: 0,
    needs_review_events: 0,
    needs_review_knowledge: 0,
    open_tasks: 0,
    candidate_insights: 0
  });
  assert.equal(overview.daily_review.status, "not_run_yet");
  assert.equal(overview.components.d1.status, "ok");
  assert.equal(overview.components.mcp.status, "not_configured");
  assert.equal(overview.components.backup.status, "not_configured");
  assert.deepEqual(overview.recent_activity, []);
  const connections = await api("/api/v1/dashboard/connections");
  assert.deepEqual(connections.payload.graph, { focus: null, nodes: [], edges: [], total_links: 0, truncated: false });
});

test("seeded Overview reflects actual D1 counts and failure state", async () => {
  await seedDashboard();

  const result = await api("/api/v1/dashboard/overview");
  assert.equal(result.response.status, 200);

  const overview = result.payload.overview;
  assert.deepEqual(overview.counts, {
    pending_events: 1,
    needs_review_events: 1,
    needs_review_knowledge: 1,
    open_tasks: 1,
    candidate_insights: 1
  });

  assert.equal(overview.daily_review.status, "failed");
  assert.equal(overview.daily_review.failure_code, "mcp_unavailable");
  assert.equal(overview.daily_review.model, "gpt-5.6-sol");
  assert.equal(overview.components.mcp.status, "failed");
  assert.equal(overview.components.backup.status, "not_configured");
  assert.equal(overview.recent_activity.length > 0, true);
});

test("Events filters are validated and detail exposes downstream entities", async () => {
  await seedDashboard();

  const filtered = await api(
    "/api/v1/dashboard/events?status=pending&evidence_basis=user_explicit"
  );
  assert.equal(filtered.response.status, 200);
  assert.equal(filtered.payload.events.length, 1);
  assert.equal(filtered.payload.events[0].event_id, "event:dashboard:pending");

  const invalid = await api("/api/v1/dashboard/events?status=bogus");
  assert.equal(invalid.response.status, 400);
  assert.equal(invalid.payload.error.code, "validation_error");

  const detail = await api(
    "/api/v1/dashboard/events/event%3Adashboard%3Apending"
  );
  assert.equal(detail.response.status, 200);
  assert.equal(detail.payload.detail.event.summary, "Pending explicit event");
  assert.equal(detail.payload.detail.downstream.knowledge.length, 1);
  assert.equal(detail.payload.detail.downstream.tasks.length, 1);
  assert.equal(detail.payload.detail.downstream.insights.length, 1);
  assert.equal(detail.payload.detail.downstream.relations.length, 1);
});

test("Knowledge detail exposes provenance, revisions and related entities", async () => {
  await seedDashboard();

  const list = await api(
    "/api/v1/dashboard/knowledge?kind=preference&status=active"
  );
  assert.equal(list.response.status, 200);
  assert.equal(list.payload.knowledge.length, 1);
  assert.equal(list.payload.knowledge[0].knowledge_id, "knowledge:dashboard:active");

  const detail = await api(
    "/api/v1/dashboard/knowledge/knowledge%3Adashboard%3Aactive"
  );
  assert.equal(detail.response.status, 200);
  assert.equal(detail.payload.detail.knowledge.sources.length, 1);
  assert.equal(
    detail.payload.detail.knowledge.sources[0].event_id,
    "event:dashboard:pending"
  );
  assert.equal(detail.payload.detail.revisions.length, 2);
  assert.equal(detail.payload.detail.relations.length, 1);
  assert.equal(
    detail.payload.detail.revisions[1].after.statement,
    "Updated explicit preference used by the Dashboard test."
  );
});

test("Task detail exposes its origin Event and relations", async () => {
  await seedDashboard();

  const list = await api(
    "/api/v1/dashboard/tasks?status=open&project_key=personal-context"
  );
  assert.equal(list.response.status, 200);
  assert.equal(list.payload.tasks.length, 1);

  const detail = await api(
    "/api/v1/dashboard/tasks/task%3Adashboard%3Aopen"
  );
  assert.equal(detail.response.status, 200);
  assert.equal(detail.payload.detail.task.title, "Dashboard open task");
  assert.equal(
    detail.payload.detail.origin_event.event_id,
    "event:dashboard:pending"
  );
  assert.equal(detail.payload.detail.relations.length, 1);
});

test("Insight detail exposes supporting Events", async () => {
  await seedDashboard();

  const list = await api(
    "/api/v1/dashboard/insights?type=connection&status=candidate"
  );
  assert.equal(list.response.status, 200);
  assert.equal(list.payload.insights.length, 1);

  const detail = await api(
    "/api/v1/dashboard/insights/insight%3Adashboard%3Acandidate"
  );
  assert.equal(detail.response.status, 200);
  assert.equal(detail.payload.detail.insight.title, "Dashboard candidate insight");
  assert.equal(detail.payload.detail.sources.length, 1);
  assert.equal(
    detail.payload.detail.sources[0].event_id,
    "event:dashboard:pending"
  );
});

test("Runs view exposes failure details instead of reporting success", async () => {
  await seedDashboard();

  const result = await api("/api/v1/dashboard/runs");
  assert.equal(result.response.status, 200);
  assert.equal(result.payload.runs.length, 1);
  assert.equal(result.payload.runs[0].status, "failed");
  assert.equal(result.payload.runs[0].failure_code, "mcp_unavailable");
  assert.equal(result.payload.runs[0].needs_review_count, 2);
});

test("Dashboard static assets expose all required views and mobile rules", async () => {
  const index = await worker.fetch("/");
  assert.equal(index.status, 200);
  const html = await index.text();

  for (const view of ["overview", "events", "knowledge", "connections", "tasks", "insights", "runs"]) {
    assert.match(html, new RegExp(`data-view-panel=["']${view}["']`));
  }
  assert.match(html, /<dialog id="detail-dialog"/);

  const jsResponse = await worker.fetch("/app.js");
  assert.equal(jsResponse.status, 200);
  const js = await jsResponse.text();
  assert.match(js, /async function openEvent/);
  assert.match(js, /async function openKnowledge/);
  assert.match(js, /async function openTask/);
  assert.match(js, /async function openInsight/);
  assert.match(js, /if \(!dialog\.open\) dialog\.showModal\(\)/);
  assert.match(js, /async function systemReadiness/);
  assert.match(js, /readiness\.ready/);
  assert.match(js, /直近バッチ記録の鮮度/);
  assert.match(js, /直近バッチの保存結果/);
  assert.match(html, /1バッチの成功やサービスの正常判定は、日次全体の完了を意味しません/);
  assert.doesNotMatch(js, /const requiredComponentsHealthy/);
  assert.doesNotMatch(js, /const dailyReviewHealthy/);
    // Owner writes are version checked; one shared POST supports work links/situation.
    assert.equal([...js.matchAll(/\bmethod\s*:/g)].length, 3);
    assert.match(js, /expected_task_version:read\.task\.version/);
  assert.match(js, /fetch\('\/api\/v1\/dashboard\/inspection\/actions'/);
  assert.match(html, /id="view-inspection"/);
  assert.match(js, /fetch\('\/api\/v1\/context\/capsule', \{ method: 'POST'/);
  assert.match(js, /expected_version: capsule\?\.version/);
  assert.match(js, /if \(!response\.ok \|\| !body\.saved\)/);
  assert.doesNotMatch(js, /method:\s*['"](?:DELETE|PATCH|PUT)['"]/);

  const cssResponse = await worker.fetch("/styles.css");
  assert.equal(cssResponse.status, 200);
  const css = await cssResponse.text();
  assert.match(css, /@media\s*\(max-width:\s*760px\)/);
  assert.match(css, /grid-template-columns:\s*1fr/);
  // Explicitly keep author display rules from revealing every hidden view.
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important/);
  assert.match(html, /id="current-fragment"/);
  assert.match(html, /id="runs-summary"/);
  assert.match(html, /予定日時は実行元の申告/);
});

test("Dashboard collections paginate without dropping filters or repeating rows", async () => {
  await seedDashboard();
  for (const [collection, query] of [["events", ""], ["knowledge", ""], ["tasks", ""], ["insights", ""], ["runs", ""]]) {
    const first = await api(`/api/v1/dashboard/${collection}?limit=1&offset=0${query}`);
    const next = await api(`/api/v1/dashboard/${collection}?limit=1&offset=1${query}`);
    assert.equal(first.response.status, 200);
    assert.equal(next.response.status, 200);
    assert.equal(first.payload[collection].length, 1);
    const id = { events: "event_id", knowledge: "knowledge_id", tasks: "task_id", insights: "insight_id", runs: "run_id" }[collection];
    if (next.payload[collection].length) assert.notEqual(first.payload[collection][0][id], next.payload[collection][0][id]);
    for (const offset of ["-1", "abc", "1.5", "100001", "1%20OR%201=1"]) {
      assert.equal((await api(`/api/v1/dashboard/${collection}?offset=${offset}`)).response.status, 400);
    }
  }
  const emptyPage = await api("/api/v1/dashboard/events?status=pending&limit=1&offset=1");
  assert.deepEqual(emptyPage.payload.events, []);
  const firstPage = await api("/api/v1/dashboard/events?status=pending&limit=1&offset=0");
  assert.equal(firstPage.payload.events[0].event_id, "event:dashboard:pending");
});

test("connections expose stored provenance and relationships with their evidence status", async () => {
  await seedDashboard();
  const before = (await api("/api/v1/dashboard/overview")).payload.overview.counts;
  const result = await api("/api/v1/dashboard/connections?knowledge_id=knowledge%3Adashboard%3Aactive");
  assert.equal(result.response.status, 200);
  const graph = result.payload.graph;
  assert.equal(graph.focus, "knowledge/knowledge:dashboard:active");
  assert.equal(graph.total_links, 2);
  assert.equal(graph.nodes.length, 3);
  assert.equal(graph.truncated, false);
  const source = graph.edges.find(edge => edge.basis === "source");
  assert.equal(source.source, "event/event:dashboard:pending");
  assert.equal(source.target, graph.focus);
  assert.equal(source.label, "supports");
  const relation = graph.edges.find(edge => edge.id === "relation:dashboard:knowledge-task");
  assert.equal(relation.target, "task/task:dashboard:open");
  assert.equal(relation.basis, "explicit");
  assert.equal(relation.status, "confirmed");
  assert.equal(graph.nodes.find(node => node.type === "task").title, "Dashboard open task");
  assert.deepEqual((await api("/api/v1/dashboard/overview")).payload.overview.counts, before);
  assert.equal((await api("/api/v1/dashboard/connections?knowledge_id=knowledge:missing")).response.status, 404);
  assert.equal((await api("/api/v1/dashboard/connections?knowledge_id=%3Cscript%3E")).response.status, 400);
});

test("connections retain candidate inference and exclude rejected or archived relationships", async () => {
  for (const status of ["candidate", "rejected", "archived"]) {
    const created = await api("/api/v1/relations", { method: "POST", body: {
      relation_id: `relation:dashboard:${status}`, source_type: "knowledge", source_id: "knowledge:dashboard:active",
      target_type: "knowledge", target_id: "knowledge:dashboard:review", relation_type: "related_to", basis: "inferred", status, confidence: "tentative"
    } });
    assert.equal(created.response.status, 201);
  }
  const graph = (await api("/api/v1/dashboard/connections?knowledge_id=knowledge:dashboard:active")).payload.graph;
  assert.equal(graph.total_links, 3);
  const inferred = graph.edges.find(edge => edge.id === "relation:dashboard:candidate");
  assert.equal(inferred.basis, "inferred");
  assert.equal(inferred.status, "candidate");
  assert.equal(graph.edges.some(edge => ["rejected", "archived"].includes(edge.status)), false);
});

test("large connection neighbourhoods are bounded and disclose omitted links", async () => {
  for (let index = 0; index < 14; index++) {
    const id = `event:dashboard:source-${index}`;
    const created = await api("/api/v1/events", { method: "POST", body: {
      event_id: id, source_type: "test", source_key: `dashboard:source-${index}`,
      captured_at: "2026-10-03T00:00:00Z", summary: `Graph source ${index}`, evidence_basis: "user_explicit"
    } });
    assert.equal(created.response.status, 201);
    await env.DB.prepare("INSERT INTO knowledge_sources (knowledge_id, event_id, relation, created_at) VALUES (?1, ?2, 'supports', ?3)")
      .bind("knowledge:dashboard:active", id, "2026-10-03T00:00:00Z").run();
  }
  const graph = (await api("/api/v1/dashboard/connections?knowledge_id=knowledge:dashboard:active")).payload.graph;
  assert.equal(graph.total_links, 17);
  assert.equal(graph.edges.filter(edge => edge.basis === "source").length, 12);
  assert.equal(graph.edges.length, 14);
  assert.equal(graph.truncated, true);
  assert.ok(graph.nodes.length <= 25);
});

test('target workboard is an independent owner read-only Dashboard page',async()=>{
  await seedDashboard();
  const {response,payload}=await api('/api/v1/dashboard/workboard');
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const board=payload.workboard;
  assert.equal(board.coverage.runtime.status,'complete');
  assert.equal(board.coverage.github.status,'engineering_disabled');
  assert.equal(board.status,'partial');
  const target=board.targets.find(t=>t.id==='vnext');
  const goal=target.goals.find(g=>g.sources.some(s=>s.id==='task:dashboard:open'));
  assert.equal(goal.status,'open');
  assert.ok(goal.goal);
  const index=await worker.fetch('/');
  assert.match(await index.text(),/href="\/workboard.html"/);
  const html=await worker.fetch('/workboard.html');
  assert.equal(html.status,200);
  const markup=await html.text();
  assert.match(markup,/対象別の進捗/);
  assert.match(markup,/workboard-view\.js/);
  assert.match(markup,/wb-source-coverage/);
  const script=await worker.fetch('/workboard-view.js');
  assert.equal(script.status,200);
  assert.doesNotMatch(await script.text(),/method\s*:\s*['"](?:POST|PUT|PATCH|DELETE)['"]/);
  const post=await api('/api/v1/dashboard/workboard',{method:'POST',body:{}});
  assert.ok(post.response.status>=400);
});
