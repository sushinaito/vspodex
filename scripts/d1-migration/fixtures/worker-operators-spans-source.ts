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
import { clipVideo, eq, sql } from '@tsukimi/db';
import { db } from '../lib/db';
import { log } from '../lib/log';
import { extractSourceSpan } from '../lib/clip-source-span';

const BATCH = 500;

export async function runBackfillClipSpans({ signal }: { signal: AbortSignal }) {
  const argv = process.argv.slice(3);
  const dryRun = argv.includes('--dry-run');
  const li = argv.indexOf('--limit');
  const limit = li === -1 ? Infinity : parseInt(argv[li + 1] ?? '', 10) || Infinity;

  const dbi = db();
  let scanned = 0;
  let written = 0;
  let lastId: string | null = null;

  while (scanned < limit) {
    if (signal.aborted) break;
    // A type alias, not an interface: aliases get the implicit index
    // signature that db.execute's Record<string, unknown> constraint needs.
    type SpanRow = {
      id: string;
      description: string | null;
      duration_seconds: number | null;
      source_platform_video_id: string | null;
    };
    // Explicit annotation: `lastId` feeds the query and is assigned from the
    // result, and TS refuses to infer through that cycle (TS7022).
    const rows: SpanRow[] = await dbi.execute<SpanRow>(sql`
      SELECT id, description, duration_seconds, source_platform_video_id
      FROM clip_video
      WHERE span_method IS NULL
        AND source_platform_video_id IS NOT NULL
        AND description IS NOT NULL
        ${lastId ? sql`AND id > ${lastId}::uuid` : sql``}
      ORDER BY id
      LIMIT ${Math.min(BATCH, limit - scanned)}
    `);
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
      await dbi
        .update(clipVideo)
        .set({
          sourceStartSeconds: span.startSeconds,
          sourceEndSeconds: span.endSeconds,
          spanMethod: span.method,
          spanConfidence: span.confidence,
        })
        .where(eq(clipVideo.id, row.id));
    }
    log.info('backfill-clip-spans: batch done', { scanned, written });
  }

  log.info('backfill-clip-spans: done', { scanned, written, dryRun });
}
