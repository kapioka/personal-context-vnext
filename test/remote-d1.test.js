import test from "node:test";
import assert from "node:assert/strict";

import {
  createRemoteD1Database,
  RemoteD1Error
} from "../src/migration/remote-d1.js";

function response(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function successResult(results = [], meta = {}) {
  return {
    success: true,
    result: [{
      success: true,
      results,
      meta
    }],
    errors: [],
    messages: []
  };
}

test("remote D1 adapter maps prepare/bind/first/all/run without exposing credentials", async () => {
  const calls = [];
  const db = createRemoteD1Database({
    accountId: "account123",
    databaseId: "database123",
    apiToken: "super-secret-token",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const body = JSON.parse(init.body);
      if (body.sql.startsWith("SELECT")) {
        return response(successResult([{ value: 7 }]));
      }
      return response(successResult([], { changes: 1 }));
    },
    apiBase: "https://api.example.test/client/v4/"
  });

  const first = await db
    .prepare("SELECT ?1 AS value")
    .bind(7)
    .first();
  assert.deepEqual(first, { value: 7 });

  const all = await db
    .prepare("SELECT ?1 AS value")
    .bind(7)
    .all();
  assert.deepEqual(all.results, [{ value: 7 }]);

  const run = await db
    .prepare("UPDATE t SET value = ?1")
    .bind(8)
    .run();
  assert.equal(run.success, true);
  assert.equal(run.meta.changes, 1);

  assert.equal(calls.length, 3);
  assert.equal(
    calls[0].url,
    "https://api.example.test/client/v4/accounts/account123/d1/database/database123/query"
  );
  assert.equal(
    calls[0].init.headers.authorization,
    "Bearer super-secret-token"
  );
  assert.deepEqual(
    JSON.parse(calls[0].init.body).params,
    [7]
  );
});

test("remote D1 adapter maps transactional batch shape and preserves order", async () => {
  let body;
  const db = createRemoteD1Database({
    accountId: "a",
    databaseId: "d",
    apiToken: "t",
    fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body);
      return response({
        success: true,
        result: [
          { success: true, results: [{ id: "one" }], meta: {} },
          { success: true, results: [{ id: "two" }], meta: {} }
        ],
        errors: [],
        messages: []
      });
    }
  });

  const statements = [
    db.prepare("SELECT ?1 AS id").bind("one"),
    db.prepare("SELECT ?1 AS id").bind("two")
  ];
  const results = await db.batch(statements);

  assert.equal(body.batch.length, 2);
  assert.deepEqual(body.batch[0].params, ["one"]);
  assert.deepEqual(results[0].results, [{ id: "one" }]);
  assert.deepEqual(results[1].results, [{ id: "two" }]);
});

test("remote D1 adapter reads database metadata", async () => {
  const db = createRemoteD1Database({
    accountId: "a",
    databaseId: "d",
    apiToken: "t",
    fetchImpl: async (_url, init) => {
      assert.equal(init.method, "GET");
      return response({
        success: true,
        result: {
          uuid: "d",
          name: "personal-context-vnext-production"
        },
        errors: [],
        messages: []
      });
    }
  });

  const info = await db.getDatabaseInfo();
  assert.equal(info.name, "personal-context-vnext-production");
});

test("remote D1 adapter fails closed on API and per-query failure", async () => {
  const fixtures = [
    () => response({
      success: false,
      result: [],
      errors: [{ code: 7500, message: "failure" }]
    }, 400),
    () => response({
      success: true,
      result: [{ success: false, results: [], meta: {} }],
      errors: [{ code: 7501, message: "query failure" }]
    })
  ];

  for (const makeResponse of fixtures) {
    const db = createRemoteD1Database({
      accountId: "a",
      databaseId: "d",
      apiToken: "secret",
      fetchImpl: async () => makeResponse()
    });

    await assert.rejects(
      () => db.prepare("SELECT 1").all(),
      (error) => {
        assert.equal(error instanceof RemoteD1Error, true);
        assert.doesNotMatch(error.message, /secret/);
        return true;
      }
    );
  }
});

test("remote D1 adapter rejects undefined and unsupported bind values locally", () => {
  const db = createRemoteD1Database({
    accountId: "a",
    databaseId: "d",
    apiToken: "t",
    fetchImpl: async () => {
      throw new Error("must not reach fetch");
    }
  });

  assert.throws(
    () => db.prepare("SELECT ?1").bind(undefined),
    (error) => error?.code === "remote_d1_bind_invalid"
  );
  assert.throws(
    () => db.prepare("SELECT ?1").bind({}),
    (error) => error?.code === "remote_d1_bind_invalid"
  );
});

test("remote D1 tolerates additive fields key order metadata and nonessential headers", async () => {
  const db = createRemoteD1Database({
    accountId: "a", databaseId: "d", apiToken: "synthetic",
    fetchImpl: async () => new Response(JSON.stringify({
      request_id: "optional", messages: [{ new_info: true }],
      result: [{ future_field: {}, meta: { new_metric: 7, served_by: "future-compatible" },
        results: [{ extra_column: "retained", value: 42 }], success: true }],
      errors: [], success: true
    }), { headers: { "content-type": "application/json; charset=utf-8", "x-new-header": "ok" } })
  });
  const result = await db.prepare("SELECT 42 AS value").all();
  assert.equal(result.results[0].value, 42);
  assert.equal(result.results[0].extra_column, "retained");
  assert.equal(result.meta.new_metric, 7);
});

test("remote D1 rejects missing success contract and incompatible result collection", async () => {
  for (const payload of [
    { result: [{ success: true, results: [] }] },
    { success: true, result: {} },
    { success: true, result: [{ results: [] }] }
  ]) {
    const db = createRemoteD1Database({
      accountId: "a", databaseId: "d", apiToken: "synthetic",
      fetchImpl: async () => response(payload)
    });
    await assert.rejects(() => db.prepare("SELECT 1").all(), RemoteD1Error);
  }
});

test("remote D1 errors never echo upstream private diagnostics", async () => {
  const db = createRemoteD1Database({
    accountId: "a", databaseId: "d", apiToken: "synthetic",
    fetchImpl: async () => response({ success: false, errors: [
      { code: 7500, message: "private-fixture-body fake-api-token SQL parameter" }
    ] }, 400)
  });
  await assert.rejects(() => db.prepare("SELECT 1").all(), (error) => {
    assert.equal(error.code, "cloudflare_d1_7500");
    assert.doesNotMatch(error.message, /private-fixture-body|fake-api-token|SQL parameter/);
    return true;
  });
});

test("remote D1 retains only the expected probe constraint classification", async () => {
  for (const payload of [
    { success: false, errors: [{ code: 7500, message: "UNIQUE constraint failed: system_write_probes.probe_id private-fixture" }] },
    { success: true, result: [{ success: false, error: "UNIQUE constraint failed: system_write_probes.probe_id" }] }
  ]) {
    const db = createRemoteD1Database({
      accountId: "a", databaseId: "d", apiToken: "synthetic", fetchImpl: async () => response(payload)
    });
    await assert.rejects(() => db.prepare("SELECT 1").all(), (error) => {
      assert.equal(error.probeConstraintFailure, true);
      assert.doesNotMatch(error.message, /private-fixture|probe_id/);
      return true;
    });
  }
});
