/**
 * One-shot: mine source time windows for clips ingested BEFORE the span
 * columns existed.
 *
 * Ingest now derives `source_start_seconds`/`source_end_seconds` from the
 * clip's description at insert time (`clip-source-span.ts`); this walks the
 * pre-existing corpus with the same extractor. Zero quota — descriptions are
 * already stored, nothing is fetched.
 *
 * Rows where the extractor finds nothing are left untouched (span columns
 * stay NULL), so re-running is idempotent-cheap: the WHERE clause only ever
 * selects rows that still have no span. Caption-align spans (span_method =
 * 'caption-align', written by the vspo-dungeon tooling) are never touched —
 * the guard is `span_method IS NULL`, not "description-ts is weaker".
 *
 * Usage:
 *   tsukimi-worker backfill-clip-spans [--dry-run] [--limit N]
 */
import { createPostgresOperatorStore } from '../lib/operators/postgres-store';
import { assertOperatorStore, type OperatorStore } from '../lib/operators/store';
import { log } from '../lib/log';
import { extractSourceSpan } from '../lib/clip-source-span';

const BATCH = 500;

export async function runBackfillClipSpans({ signal, store }: { signal: AbortSignal; store?: OperatorStore }) {
  const argv = process.argv.slice(3);
  const dryRun = argv.includes('--dry-run');
  const li = argv.indexOf('--limit');
  const limit = li === -1 ? Infinity : parseInt(argv[li + 1] ?? '', 10) || Infinity;

  if(store)assertOperatorStore(store);
  const database = store??createPostgresOperatorStore();
  let scanned = 0;
  let written = 0;
  let lastId: string | null = null;

  while (scanned < limit) {
    if (signal.aborted) break;
    const rows = await database.spans(Math.min(BATCH, limit - scanned),lastId,signal);
    if (rows.length === 0) break;
    lastId = rows[rows.length - 1]!.id;
    scanned += rows.length;

    for (const row of rows) {
      if (signal.aborted) break;
      const span = extractSourceSpan(
        row.description,
        row.source_platform_video_id,
        row.duration_seconds,
      );
      if (!span) continue;
      written += 1;
      if (dryRun) {
        log.info('backfill-clip-spans: would write (dry-run)', {
          clipVideoId: row.id,
          start: span.startSeconds,
          end: span.endSeconds,
          confidence: span.confidence,
        });
        continue;
      }
      // updated_at deliberately not bumped — this is derived metadata, not a
      // content change (same rule as the view-count refresh).
      await database.writeSpan(row.id,span,signal);
    }
    log.info('backfill-clip-spans: batch done', { scanned, written });
  }

  log.info('backfill-clip-spans: done', { scanned, written, dryRun });
}
