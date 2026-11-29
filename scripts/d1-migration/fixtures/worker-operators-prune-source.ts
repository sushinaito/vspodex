/** Existing daily retention command. Rollups require an explicit environment
 * opt-in AND a reviewed database activation. Otherwise retain legacy expiry. */
import { db } from '../lib/db';
import { log } from '../lib/log';
import { sql } from '@tsukimi/db';
import { runViewerRetention } from '../lib/viewer-retention';

const DEFAULT_RETENTION_DAYS = 180;

export async function runPruneViewerSnapshots({signal}: { signal: AbortSignal }) {
  // The scheduled GitHub Actions cron passes VIEWER_SNAPSHOT_RETENTION_DAYS as
  // an empty string (it maps to workflow_dispatch `inputs`, which don't exist
  // on a schedule trigger), so `??` isn't enough — treat blank as unset too.
  const raw = process.env.VIEWER_SNAPSHOT_RETENTION_DAYS?.trim();
  const days = raw ? Number(raw) : DEFAULT_RETENTION_DAYS;
  if (!Number.isInteger(days) || days <= 0) {
    log.error('prune-viewer-snapshots: invalid retention window', undefined, { days });
    process.exitCode = 1;
    return;
  }

  const dbi = db();
  const schema=await dbi.execute<{available:boolean}>(sql`SELECT to_regprocedure('public.maintain_viewer_snapshots(integer,integer,uuid,boolean)') IS NOT NULL AS available`);
  if(schema[0]?.available) {
    const result=await runViewerRetention(dbi,days,signal,Date.now,process.env.VIEWER_SNAPSHOT_ROLLUP_ENABLED==='1');
    log.info('prune-viewer-snapshots: tiered retention complete',{retentionDays:days,...result});
    return;
  }
  const result = await dbi.execute<{ deleted: number }>(sql`
    WITH deleted AS (
      DELETE FROM stream_viewer_snapshot
      WHERE sampled_at < NOW() - (${days}::int * INTERVAL '1 day')
      RETURNING 1
    )
    SELECT COUNT(*)::int AS deleted FROM deleted
  `);
  const deleted = result[0]?.deleted ?? 0;
  log.info('prune-viewer-snapshots: complete', { retentionDays: days, deleted });
}
