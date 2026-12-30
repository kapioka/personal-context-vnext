export class RemoteD1Error extends Error {
  constructor(message, {
    code = "remote_d1_error",
    status = 500,
    probeConstraintFailure = false
  } = {}) {
    super(message);
    this.name = "RemoteD1Error";
    this.code = code;
    this.status = status;
    this.probeConstraintFailure = probeConstraintFailure;
  }
}

export function createRemoteD1Database({
  accountId,
  databaseId,
  apiToken,
  fetchImpl = globalThis.fetch,
  apiBase = "https://api.cloudflare.com/client/v4"
}) {
  const account = requireText(accountId, "accountId");
  const database = requireText(databaseId, "databaseId");
  const token = requireText(apiToken, "apiToken");

  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchImpl must be a function");
  }

  return new RemoteD1Database({
    accountId: account,
    databaseId: database,
    apiToken: token,
    fetchImpl,
    apiBase: String(apiBase).replace(/\/$/, "")
  });
}

class RemoteD1Database {
  constructor(config) {
    this.config = config;
  }

  prepare(sql) {
    return new RemoteD1Statement(this, requireSql(sql), []);
  }

  async batch(statements) {
    if (!Array.isArray(statements) || statements.length === 0) {
      throw new RemoteD1Error(
        "D1 batch requires at least one prepared statement",
        { code: "remote_d1_batch_invalid", status: 400 }
      );
    }

    const queries = statements.map((statement) => {
      if (!(statement instanceof RemoteD1Statement) || statement.db !== this) {
        throw new RemoteD1Error(
          "D1 batch contains an invalid prepared statement",
          { code: "remote_d1_batch_invalid", status: 400 }
        );
      }
      return statement.toQuery();
    });

    const result = await this.queryBody({ batch: queries });
    if (result.length !== statements.length) {
      throw new RemoteD1Error(
        "D1 batch returned an unexpected result count",
        { code: "remote_d1_result_mismatch", status: 502 }
      );
    }
    return result;
  }

  async query(statement) {
    const result = await this.queryBody(statement.toQuery());
    if (result.length !== 1) {
      throw new RemoteD1Error(
        "D1 query returned an unexpected result count",
        { code: "remote_d1_result_mismatch", status: 502 }
      );
    }
    return result[0];
  }

  async queryBody(body) {
    const url =
      this.config.apiBase +
      "/accounts/" + encodeURIComponent(this.config.accountId) +
      "/d1/database/" + encodeURIComponent(this.config.databaseId) +
      "/query";

    const response = await this.config.fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: "Bearer " + this.config.apiToken,
        "content-type": "application/json",
        accept: "application/json"
      },
      body: JSON.stringify(body)
    });

    const payload = await readJsonResponse(response);

    if (!response.ok || payload?.success !== true) {
      throw apiFailure(response.status, payload);
    }

    const result = Array.isArray(payload.result) ? payload.result : [];
    for (const item of result) {
      if (item?.success !== true) {
        throw apiFailure(response.status, payload);
      }
    }

    return result.map(normalizeResult);
  }

  async getDatabaseInfo() {
    const url =
      this.config.apiBase +
      "/accounts/" + encodeURIComponent(this.config.accountId) +
      "/d1/database/" + encodeURIComponent(this.config.databaseId);

    const response = await this.config.fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: "Bearer " + this.config.apiToken,
        accept: "application/json"
      }
    });
    const payload = await readJsonResponse(response);
    if (!response.ok || payload?.success !== true || !payload.result) {
      throw apiFailure(response.status, payload);
    }
    return payload.result;
  }
}

class RemoteD1Statement {
  constructor(db, sql, params) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new RemoteD1Statement(
      this.db,
      this.sql,
      params.map(normalizeParam)
    );
  }

  toQuery() {
    return {
      sql: this.sql,
      ...(this.params.length ? { params: this.params } : {})
    };
  }

  async first(column) {
    const result = await this.db.query(this);
    const row = result.results?.[0] ?? null;
    if (column === undefined) return row;
    if (!row || !Object.prototype.hasOwnProperty.call(row, column)) {
      throw new RemoteD1Error(
        "Requested D1 first() column was not returned",
        { code: "remote_d1_column_missing", status: 500 }
      );
    }
    return row[column];
  }

  async all() {
    return this.db.query(this);
  }

  async run() {
    return this.db.query(this);
  }
}

function normalizeParam(value) {
  if (value === null) return null;
  if (value === undefined) {
    throw new RemoteD1Error(
      "Undefined D1 bind parameters are not supported",
      { code: "remote_d1_bind_invalid", status: 400 }
    );
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RemoteD1Error(
        "Non-finite D1 bind parameters are not supported",
        { code: "remote_d1_bind_invalid", status: 400 }
      );
    }
    return value;
  }
  if (typeof value === "string") return value;

  throw new RemoteD1Error(
    "Unsupported D1 bind parameter type",
    { code: "remote_d1_bind_invalid", status: 400 }
  );
}

function normalizeResult(value) {
  return {
    success: value?.success === true,
    meta: value?.meta ?? {},
    results: Array.isArray(value?.results) ? value.results : []
  };
}

async function readJsonResponse(response) {
  try {
    return await response.json();
  } catch {
    throw new RemoteD1Error(
      "Cloudflare D1 API returned invalid JSON",
      { code: "remote_d1_invalid_response", status: 502 }
    );
  }
}

function apiFailure(httpStatus, payload) {
  const first = Array.isArray(payload?.errors) ? payload.errors[0] : null;
  const rawCode = String(first?.code ?? "");
  const apiCode = /^\d+$/.test(rawCode) ? rawCode : null;
  const diagnostics = [first?.message, ...(Array.isArray(payload?.result)
    ? payload.result.map((item) => typeof item?.error === "string" ? item.error : item?.error?.message)
    : [])];
  const probeConstraintFailure = diagnostics.some((message) =>
    typeof message === "string" &&
    /UNIQUE constraint failed:\s*system_write_probes\.probe_id\b/i.test(message)
  );
  return new RemoteD1Error(
    "Cloudflare D1 API request failed",
    {
      code: apiCode
        ? "cloudflare_d1_" + apiCode
        : "cloudflare_d1_api_failed",
      probeConstraintFailure,
      status: Number.isInteger(httpStatus) && httpStatus >= 400
        ? httpStatus
        : 502
    }
  );
}

function requireSql(value) {
  const sql = requireText(value, "sql");
  if (sql.includes("\u0000")) {
    throw new RemoteD1Error(
      "D1 SQL must not contain NUL",
      { code: "remote_d1_sql_invalid", status: 400 }
    );
  }
  return sql;
}

function requireText(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(field + " must be a non-empty string");
  }
  return value.trim();
}
