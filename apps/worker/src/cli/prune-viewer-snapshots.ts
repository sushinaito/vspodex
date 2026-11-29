/** Existing daily retention command. Rollups require an explicit environment
 * opt-in AND a reviewed database activation. Otherwise retain legacy expiry. */
import { createPostgresOperatorStore } from '../lib/operators/postgres-store';
import { assertOperatorStore, type OperatorStore } from '../lib/operators/store';
import { log } from '../lib/log';

const DEFAULT_RETENTION_DAYS = 180;

/** VIEWER_SNAPSHOT_RETENTION_DAYS when set, else 180; not validated here. */
function retentionDays(): number {
  // A manual workflow_dispatch run with the input left blank passes
  // VIEWER_SNAPSHOT_RETENTION_DAYS as an empty string, so `??` isn't enough —
  // treat blank as unset too.
  const raw = process.env.VIEWER_SNAPSHOT_RETENTION_DAYS?.trim();
  return raw ? Number(raw) : DEFAULT_RETENTION_DAYS;
}

const validRetention = (days: number) => Number.isInteger(days) && days > 0;

async function prune(days: number, signal: AbortSignal, store?: OperatorStore) {
  if(store)assertOperatorStore(store);
  const result=await (store??createPostgresOperatorStore()).prune(days,signal,process.env.VIEWER_SNAPSHOT_ROLLUP_ENABLED==='1');
  if(result.tiered)log.info('prune-viewer-snapshots: tiered retention complete',{retentionDays:days,...result.totals});
  else log.info('prune-viewer-snapshots: complete',{retentionDays:days,deleted:result.deleted});
}

export async function runPruneViewerSnapshots({signal,store}: { signal: AbortSignal; store?: OperatorStore }) {
  const days = retentionDays();
  if (!validRetention(days)) {
    log.error('prune-viewer-snapshots: invalid retention window', undefined, { days });
    process.exitCode = 1;
    return;
  }
  await prune(days, signal, store);
}

/** Daemon daily-job entry (DAILY_JOBS in serve.ts): the same window, flag and
 * store as the CLI, but an invalid window throws, so the slot is recorded
 * 'failed' rather than 'ok' and the long-lived daemon's exit code is untouched. */
export async function runDailyPruneViewerSnapshots({signal,store}: { signal: AbortSignal; store?: OperatorStore }) {
  const days = retentionDays();
  if (!validRetention(days)) throw new Error(`prune-viewer-snapshots: invalid retention window (${days})`);
  await prune(days, signal, store);
}
