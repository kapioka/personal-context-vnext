import { listComponentStatuses } from "../resilience/status.js";
import { getInspectionSummary } from '../inspection/service.js';
import { cronControls } from '../runtime/cron-status.js';
import { releaseId } from './release.js';
import {connectionPolicy} from '../mcp/connection-policy.js';

export async function readSchemaVersion(db) {
  const row = await db
    .prepare("SELECT value FROM system_meta WHERE key = ?1")
    .bind("schema_version")
    .first();
  return row?.value ?? "unknown";
}

export async function dbHealth(db) {
  const started = Date.now();
  try {
    const row = await db.prepare("SELECT 1 AS ok").first();
    return {
      ok: Number(row?.ok) === 1,
      latency_ms: Date.now() - started
    };
  } catch {
    return {
      ok: false,
      latency_ms: Date.now() - started
    };
  }
}

export async function runWriteProbe(db, probeId) {
  const statements = [
    db.prepare("INSERT INTO system_write_probes (probe_id) VALUES (?1)").bind(probeId),
    db.prepare("SELECT probe_id FROM system_write_probes WHERE probe_id = ?1").bind(probeId),
    db.prepare("DELETE FROM system_write_probes WHERE probe_id = ?1").bind(probeId)
  ];

  const results = await db.batch(statements);
  const observed = results?.[1]?.results?.[0]?.probe_id ?? null;

  if (observed !== probeId) {
    throw new Error("D1 write probe read-back mismatch");
  }

  return { ok: true };
}

export async function systemHealth(env) {
  const database = await dbHealth(env.DB);
  let schemaVersion = "unavailable";

  if (database.ok) {
    try {
      schemaVersion = await readSchemaVersion(env.DB);
    } catch {
      database.ok = false;
    }
  }

  return {
    ok: database.ok,
    service: "personal-context-vnext",
    version: env.APP_VERSION ?? "dev",
    release_id: releaseId(),
    schema_version: schemaVersion,
    connection_policy:connectionPolicy(env),
    runtime_controls: database.ok ? await cronControls(env) : {
      emergency_read_only: env.EMERGENCY_READ_ONLY === 'true', cron_disabled: env.CRON_DISABLED === 'true' || env.EMERGENCY_READ_ONLY === 'true', jobs_available: false, jobs: [] },
    database
  };
}


function dailyReviewMaxAgeHours(env) {
  const raw = env.DAILY_REVIEW_MAX_AGE_HOURS ?? "36";
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

export async function systemReadiness(env, health = null) {
  health ??= await systemHealth(env);

  if (!health.ok) {
    return {
      ready: false,
      service: health.service,
      version: health.version,
      release_id: health.release_id,
      schema_version: health.schema_version,
      database: health.database,
      components: [],
      daily_review: { status: "unavailable" },
      reasons: ["d1_unhealthy"]
    };
  }

  const components = await listComponentStatuses(env.DB);
  const byName = Object.fromEntries(
    components.map((item) => [item.component, item])
  );
  const latestRun = await env.DB.prepare(
    `SELECT run_id, status, model, failure_code, started_at, completed_at
     FROM review_runs
     ORDER BY COALESCE(completed_at, started_at) DESC, run_id DESC
     LIMIT 1`
  ).first();

  const reasons = [];
  if(health.runtime_controls.emergency_read_only)reasons.push('emergency_read_only');
  else if(health.runtime_controls.cron_disabled)reasons.push('cron_disabled');
  if(!health.runtime_controls.jobs_available)reasons.push('cron_controls_unavailable');
  for(const job of health.runtime_controls.jobs)if(['paused','incomplete'].includes(job.state))reasons.push(`cron:${job.job}:${job.state}`);
  for (const component of ["mcp", "backup", "daily_review"]) {
    const status = byName[component]?.status ?? "not_configured";
    if (status !== "ok") {
      reasons.push(`component:${component}:${status}`);
    }
  }

  const dailyStatus = latestRun?.status ?? "not_run_yet";
  const maxAgeHours = dailyReviewMaxAgeHours(env);
  let dailyReviewAgeHours = null;
  let dailyReviewFresh = false;

  if (!["success", "noop"].includes(dailyStatus)) {
    reasons.push(`daily_review_run:${dailyStatus}`);
  } else if (maxAgeHours === null) {
    reasons.push("daily_review_freshness_config_invalid");
  } else {
    const reference = latestRun.completed_at ?? latestRun.started_at;
    const completedMs = Date.parse(reference);
    if (!Number.isFinite(completedMs)) {
      reasons.push("daily_review_timestamp_invalid");
    } else {
      dailyReviewAgeHours = Math.max(
        0,
        (Date.now() - completedMs) / (60 * 60 * 1000)
      );
      dailyReviewFresh = dailyReviewAgeHours <= maxAgeHours;
      if (!dailyReviewFresh) {
        reasons.push("daily_review_stale");
      }
    }
  }

  const inspection=await getInspectionSummary(env.DB);
  for(const finding of inspection.findings)reasons.push(`connection_inspection:${finding.code}`);
  if(!inspection.monitor.fresh)reasons.push('connection_inspection:watchdog_stale');
  return {
    ready: reasons.length === 0,
    connection_inspection:{last_success_at:inspection.last_success_at,findings:inspection.findings.map(f=>f.code),monitor:inspection.monitor},
    service: health.service,
    version: health.version,
    release_id: health.release_id,
    schema_version: health.schema_version,
    database: health.database,
    components,
    daily_review: latestRun
      ? {
          run_id: latestRun.run_id,
          status: latestRun.status,
          model: latestRun.model,
          failure_code: latestRun.failure_code,
          started_at: latestRun.started_at,
          completed_at: latestRun.completed_at,
          age_hours: dailyReviewAgeHours,
          max_age_hours: maxAgeHours,
          fresh: dailyReviewFresh
        }
      : {
          status: "not_run_yet",
          age_hours: null,
          max_age_hours: maxAgeHours,
          fresh: false
        },
    reasons
  };
}
