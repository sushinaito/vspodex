/**
 * One-shot drain of streams stuck at `scheduled` past their start time.
 *
 * The daemon runs the same sweep on a slow cadence (see cli/poll.ts), one
 * batch at a time. This command loops until the backlog is empty, which is
 * what you want after shipping the fix — or after a stretch of worker
 * downtime — rather than waiting out one batch per 15 minutes.
 *
 *   tsukimi-worker reconcile-scheduled [--limit N] [--max-batches N]
 *
 * Each batch is one `videos.list` call (1 quota unit) covering up to 50 ids.
 */
import { reconcileStaleScheduled } from '../lib/reconcile-stale-scheduled';
import { log } from '../lib/log';
import type { ScheduledRepairStore } from '../lib/scheduled-repair-store';

const MAX_BATCHES_DEFAULT = 20;

export async function runReconcileScheduled({ signal, store }: { signal: AbortSignal; store?: ScheduledRepairStore }) {
  const limit = intArg('--limit') ?? 50;
  const maxBatches = intArg('--max-batches') ?? MAX_BATCHES_DEFAULT;

  const totals = { checked: 0, resolved: 0, hidden: 0, batches: 0 };
  for (let i = 0; i < maxBatches; i++) {
    if (signal.aborted) break;
    const res = await reconcileStaleScheduled({ signal, limit, store });
    if (res.checked === 0) break;
    totals.checked += res.checked;
    totals.resolved += res.resolved;
    totals.hidden += res.hidden;
    totals.batches += 1;
    log.info('reconcile-scheduled: batch', { batch: i + 1, ...res });
  }

  // The loop exits on an empty batch OR on the cap. Say which, so a run that
  // stopped early isn't misread as "backlog drained".
  if (totals.batches >= maxBatches) {
    log.warn('reconcile-scheduled: hit --max-batches; backlog may remain', {
      maxBatches,
      ...totals,
    });
  } else {
    log.info('reconcile-scheduled: done', totals);
  }
}

function intArg(flag: string): number | null {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return null;
  const parsed = parseInt(process.argv[idx + 1] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}
