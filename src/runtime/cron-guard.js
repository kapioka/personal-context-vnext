import { cronDisabled, guardedDatabase } from './cost-guard.js';
import { runInspectionMonitor } from '../inspection/service.js';
import { syncEngineeringIssues } from '../engineering/issues.js';
import { runCognitiveMaintenance } from '../context/maintenance.js';
import { recordComponentStatus } from '../resilience/status.js';

export async function runGuardedCron(env, at, jobs) {
  if (cronDisabled(env)) return { status: 'disabled', jobs: [] };
  const db = guardedDatabase(env.DB), runtime = { ...env, DB: db };
  const selected = jobs ?? [
    // Watchdog gets the first opportunity even when an optional job exhausts D1.
    ['inspection_monitor', () => runInspectionMonitor(db, at)],
    ...(env.ENGINEERING_SYNC_ENABLED === 'true' ? [['engineering_sync', async () => {
      const result = await syncEngineeringIssues(runtime, { at, trigger: 'cron' });
      if (result.sources?.some(item => ['failed', 'not_configured'].includes(item.status))) throw new Error('engineering_sync_failed');
      return result;
    }]] : []),
    ...(env.WORK_ITEMS_ENABLED === 'true' ? [['cognitive_maintenance', async () => {
      const result = await runCognitiveMaintenance(runtime, at);
      await recordComponentStatus(db, { component: 'cognitive_maintenance', status: 'ok', updated_at: at });
      return result;
    }]] : [])
  ];
  const results = [], slot = at.slice(0, 13);
  for (const [job, action] of selected) {
    if (db.exhausted) break;
    try {
      await db.prepare('INSERT OR IGNORE INTO cron_job_state(job) VALUES(?1)').bind(job).run();
      const lease = crypto.randomUUID();
      const claimed = await db.prepare(`UPDATE cron_job_state SET lease_id=?1,lease_until=?2,last_slot=?3
        WHERE job=?4 AND failures<3 AND (lease_until IS NULL OR lease_until<=?5)
        AND (last_slot IS NULL OR last_slot<>?3) RETURNING job`)
        .bind(lease, new Date(Date.parse(at) + 120000).toISOString(), slot, job, at).first();
      if (!claimed) { results.push({ job, status: 'paused_or_duplicate' }); continue; }
      try {
        await action(runtime);
        await db.prepare(`UPDATE cron_job_state SET failures=0,lease_id=NULL,lease_until=NULL,last_success_at=?1,failure_code=NULL
          WHERE job=?2 AND lease_id=?3`).bind(at, job, lease).run();
        results.push({ job, status: 'ok' });
      } catch (error) {
        if (db.exhausted) throw error;
        await db.prepare(`UPDATE cron_job_state SET failures=failures+1,lease_id=NULL,lease_until=NULL,failure_code='cron_job_failed'
          WHERE job=?1 AND lease_id=?2`).bind(job, lease).run();
        results.push({ job, status: 'failed' });
      }
    } catch (error) {
      console.error(JSON.stringify({ event: 'cron_guard_failed', job, code: error.code ?? 'cron_storage_failed' }));
      results.push({ job, status: 'storage_failed' });
      // No further bookkeeping/retry when storage is unavailable.
      break;
    }
  }
  return { status: 'bounded', jobs: results };
}
