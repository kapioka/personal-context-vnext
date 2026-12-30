export async function cronControls(env, at = new Date().toISOString()) {
  const controls = { emergency_read_only: env.EMERGENCY_READ_ONLY === 'true',
    cron_disabled: env.CRON_DISABLED === 'true' || env.EMERGENCY_READ_ONLY === 'true', jobs_available: false, jobs: [] };
  try {
    const rows = (await env.DB.prepare(`SELECT job,failures,lease_until,last_slot,last_success_at,failure_code
      FROM cron_job_state WHERE job IN ('inspection_monitor','engineering_sync','cognitive_maintenance') ORDER BY job`).all()).results ?? [];
    const byName = new Map(rows.map(row => [row.job, row]));
    controls.jobs = [ ['inspection_monitor', true], ['engineering_sync', env.ENGINEERING_SYNC_ENABLED === 'true'],
      ['cognitive_maintenance', env.WORK_ITEMS_ENABLED === 'true'] ].map(([job, enabled]) => {
      const row = byName.get(job), failures = Number(row?.failures ?? 0);
      const state = controls.cron_disabled || !enabled ? 'disabled' : failures >= 3 ? 'paused'
        : row?.lease_until ? Date.parse(row.lease_until) > Date.parse(at) ? 'running' : 'incomplete'
        : failures > 0 ? 'failed' : row?.last_success_at ? 'ready' : row?.last_slot ? 'failed' : 'not_run';
      return { job, state, failures, last_success_at: row?.last_success_at ?? null, failure_code: row?.failure_code ?? null };
    });
    controls.jobs_available = true;
  } catch { /* Unavailable is not zero jobs or healthy. Do not write telemetry. */ }
  return controls;
}
