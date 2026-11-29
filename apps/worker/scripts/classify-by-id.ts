/**
 * One-off: classify a specific stream by stream.id, ignoring the
 * "newest unclassified" ordering. Useful for forcing the classifier
 * to revisit an older stream after a code change.
 *
 * NOTE: the target must have NO stream_classification row (pickCandidates
 * skips classified streams) — DELETE it first when re-classifying.
 *
 *   pnpm --filter worker exec tsx --env-file=.env scripts/classify-by-id.ts <uuid>
 */
import { sql } from '@tsukimi/db';
import { db } from '../src/lib/db';
import { classifyStreamsTick } from '../src/lib/classify/tick';

const id = process.argv[2];
if (!id) {
  console.error('usage: classify-by-id <stream.id>');
  process.exit(1);
}

async function main() {
  // pickCandidates orders each tier by coalesce(actual_end_at, created_at)
  // DESC, so we trick it into picking our target by bumping BOTH timestamps
  // to the future and restoring them after. (Bumping created_at alone only
  // works for streams that never ended — an ended stream sorts by
  // actual_end_at and stays buried, which made this script silently pick
  // nothing for archive backfills.)
  const dbi = db();
  const before = (await dbi.execute(sql`
    SELECT created_at::text AS created_at, actual_end_at::text AS actual_end_at
    FROM stream WHERE id = ${id}::uuid
  `)) as Array<{ created_at: string; actual_end_at: string | null }>;
  if (before.length === 0) {
    console.error('stream not found:', id);
    process.exit(1);
  }
  const originalCreated = before[0]!.created_at;
  const originalEnd = before[0]!.actual_end_at;
  await dbi.execute(sql`
    UPDATE stream
    SET created_at = now() + interval '1 day',
        actual_end_at = now() + interval '1 day'
    WHERE id = ${id}::uuid
  `);
  try {
    const ctrl = new AbortController();
    const r = await classifyStreamsTick({ signal: ctrl.signal, batch: 1 });
    console.log('tick result:', r);
  } finally {
    await dbi.execute(sql`
      UPDATE stream
      SET created_at = ${originalCreated}::timestamptz,
          actual_end_at = ${originalEnd ? sql`${originalEnd}::timestamptz` : sql`NULL`}
      WHERE id = ${id}::uuid
    `);
  }
  // The worker db() pool runs with idleTimeout:0 — without an explicit exit
  // the open connection keeps the event loop alive and the script hangs
  // forever after finishing.
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
