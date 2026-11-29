import type { ApplySnapshotArgs, ApplySnapshotResult } from '@tsukimi/db';
import { applyChannelSnapshot, prepareChannelSnapshot, withD1YouTubeCommit, type PreparedChannelSnapshot } from '@tsukimi/db/d1';
import { readRows, utf8Bytes, uuid, type CommandBinding } from './d1-receipt';
import type { ArchiveBackfillStore, ArchiveBackfillTarget } from './archive-backfill-store';

const MAX_TARGETS = 2048;
const FIRST_CHUNK = 250;
/**
 * Largest archive one atomic apply holds. Every stream costs about 104 rows
 * read and 25 rows written inside the single apply transaction, and its time
 * grows with the payload (local workerd D1, 2026-10-01, apply only): 5,000
 * streams took 5.6 s with 600-byte descriptions, 8.0 s with 3 KB and 10.4 s
 * with 15 KB (YouTube's 5,000-character maximum), over half of
 * COMMIT_TIMEOUT_MS before any hosted slowdown; 10,000 took 10.9–13.4 s with
 * 600 bytes. 2,500 took 1.6–1.9 s, 4.2–5.1 s and 4.7–6.3 s (repeated runs on
 * a shared machine), under a third of the deadline in the worst case. D1
 * serializes every query behind that transaction, so the bound also caps how
 * long one channel holds the database.
 */
export const MAX_ARCHIVE_VIDEOS = 2500;
const COMMIT_TIMEOUT_MS = 20_000;
const STAGE_TIMEOUT_MS = 10_000;
/** The signed transport refuses a request body above 4 MiB and gives itself
 * 2 s to read one. A staged payload is JSON carried inside the JSON request, so
 * its escaped size is what counts; one staging call carries no more than one
 * ingest command already can (a 1 MiB payload escapes to at most ~2 MiB). */
const STAGE_REQUEST_BYTES = 2 * 1024 * 1024;
const STAGE_BATCH_COMMANDS = 48;
const RECEIPT_TTL_MS = 600_000;
const COUNTS = ['liveCount', 'scheduledCount', 'imminentScheduledCount', 'inserted', 'updated', 'transitions', 'visibleChanges'] as const;
const CLOCK = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";

// Every approved, active channel's YouTube link. The source query has no
// ORDER BY; the native read pins link id order.
const targetsSql = `SELECT l.id AS link_id,l.channel_id,l.platform_channel_id,c.slug,c.display_name
  FROM public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id
  WHERE l.platform='youtube' AND c.is_active=1 AND c.review_status='approved' ORDER BY l.id LIMIT ?1`;
const sweepStageSql = `DELETE FROM app_archive_stage WHERE id IN (
  SELECT id FROM app_archive_stage WHERE expires_at<=${CLOCK} ORDER BY expires_at LIMIT 256)`;
const replaceStageSql = 'DELETE FROM app_archive_stage WHERE channel_id=? AND operation<>?';
const stageSql = 'INSERT INTO app_archive_stage(operation,chunk,channel_id,id,request_hash,input,expires_at) VALUES(?,?,?,?,?,?,?)';
// The same expired-receipt cleanup every ingest command runs.
const sweepReceiptsSql = `DELETE FROM app_ingest_operation WHERE id IN (
  SELECT id FROM app_ingest_operation WHERE expires_at <= ${CLOCK} ORDER BY expires_at LIMIT 256)`;
const applySql = 'INSERT INTO app_archive_apply(operation,manifest) VALUES(?,?)';
const receiptsSql = `SELECT id,result,request_hash FROM app_ingest_operation
  WHERE id IN (SELECT json_extract(value,'$.id') FROM json_each(?1)) ORDER BY id`;

const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
type BatchResult = { success?: unknown; results?: unknown };
interface ReceiptRow { id?: unknown; result?: unknown; request_hash?: unknown }

/** Construction performs no I/O. */
export function createD1ArchiveBackfillStore(binding: CommandBinding, options: { firstChunk?: number } = {}): ArchiveBackfillStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function') throw new Error('Invalid archive backfill store configuration');
  const firstChunk = options.firstChunk ?? FIRST_CHUNK;
  if (!Number.isSafeInteger(firstChunk) || firstChunk < 1 || firstChunk > 1000) throw new Error('Invalid archive backfill chunk bound');

  /** Streams in playlist order, packed into commands the ingest writer
   * accepts. An empty archive is still one command: it refreshes the channel
   * metadata exactly as the source's single call does. Every command shares
   * one issue time, so they all expire together. */
  async function commands(args: ApplySnapshotArgs, issuedAt: Date) {
    if (!args.streams.length) return [await prepareChannelSnapshot(args, { issuedAt })];
    const out: PreparedChannelSnapshot[] = [];
    for (let start = 0; start < args.streams.length;) {
      let size = Math.min(firstChunk, args.streams.length - start);
      for (;;) {
        try {
          out.push(await prepareChannelSnapshot({ ...args, streams: args.streams.slice(start, start + size) }, { issuedAt }));
          break;
        } catch (error) {
          // Only the byte bound is split; any other refusal is final.
          if (!(error instanceof Error) || !/exceeds 1 MiB/.test(error.message) || size === 1) throw error;
          size = Math.ceil(size / 2);
        }
      }
      start += size;
    }
    return out;
  }

  /** Stage every command in committed calls that each fit one transport
   * request. A staged row has no application effect, so a failed or unclear
   * staging call stops here with nothing applied; it is not retried. */
  async function stage(operation: string, channelId: string, prepared: readonly PreparedChannelSnapshot[], expiresAt: string) {
    const groups: number[][] = [];
    let group: number[] = [], bytes = 0;
    prepared.forEach((command, chunk) => {
      const size = utf8Bytes(JSON.stringify(command.payload)) + 512;
      if (group.length && (bytes + size > STAGE_REQUEST_BYTES || group.length >= STAGE_BATCH_COMMANDS)) { groups.push(group); group = []; bytes = 0; }
      group.push(chunk); bytes += size;
    });
    groups.push(group);
    for (const [index, chunks] of groups.entries()) {
      // The first call also clears expired staging and anything an earlier,
      // failed run left for this channel.
      const statements = [
        ...(index === 0 ? [binding.prepare(sweepStageSql), binding.prepare(replaceStageSql).bind(channelId, operation)] : []),
        ...chunks.map((chunk) => {
          const command = prepared[chunk]!;
          return binding.prepare(stageSql).bind(operation, chunk, channelId, command.id, command.requestHash, command.payload, expiresAt);
        }),
      ];
      let results: unknown;
      try {
        results = await withD1YouTubeCommit(STAGE_TIMEOUT_MS, () => binding.batch(statements));
      } catch (error) {
        throw new Error(`Archive staging failed for operation ${operation}; no stream was applied: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      if (!Array.isArray(results) || results.length !== statements.length || results.some((r: BatchResult) => r?.success !== true)) {
        throw new Error(`Archive staging unacknowledged for operation ${operation}; no stream was applied`);
      }
    }
  }

  /** One D1 batch applies the whole staged archive or none of it. An unclear
   * answer is never retried: the apply removes its staged rows in the same
   * transaction, so staged rows left for the operation mean it did not commit. */
  async function apply(operation: string, prepared: readonly PreparedChannelSnapshot[]): Promise<ApplySnapshotResult> {
    const manifest = JSON.stringify(prepared.map((command) => ({ id: command.id, hash: command.requestHash })));
    const reconcile = (detail: string) => `Archive apply outcome unknown for operation ${operation} (${prepared.length} ingest commands): ${detail}; `
      + 'reconcile before rerunning (staged rows left for the operation mean nothing was applied); do not retry';
    let results: unknown;
    try {
      results = await withD1YouTubeCommit(COMMIT_TIMEOUT_MS, () => binding.batch([
        binding.prepare(sweepReceiptsSql),
        binding.prepare(applySql).bind(operation, manifest),
        binding.prepare(receiptsSql).bind(manifest),
      ]));
    } catch (error) {
      throw new Error(reconcile(error instanceof Error ? error.message : String(error)), { cause: error });
    }
    const receipts = Array.isArray(results) && results.length === 3 && results.every((r: BatchResult) => r?.success === true)
      ? (results[2] as { results?: unknown }).results : undefined;
    if (!Array.isArray(receipts) || receipts.length !== prepared.length) throw new Error(reconcile('incomplete receipt'));
    const byId = new Map<unknown, ReceiptRow>();
    for (const row of receipts as unknown[]) if (row && typeof row === 'object') byId.set((row as ReceiptRow).id, row as ReceiptRow);
    const total: ApplySnapshotResult = { liveCount: 0, scheduledCount: 0, imminentScheduledCount: 0, inserted: 0, updated: 0, transitions: 0, visibleChanges: 0 };
    for (const command of prepared) {
      const receipt = byId.get(command.id);
      if (!receipt || receipt.request_hash !== command.requestHash || typeof receipt.result !== 'string') throw new Error(reconcile('invalid receipt'));
      const result = JSON.parse(receipt.result) as ApplySnapshotResult;
      for (const key of COUNTS) {
        if (!Number.isInteger(result[key]) || result[key] < 0 || result[key] > 2000) throw new Error(reconcile('invalid receipt'));
        total[key] += result[key];
      }
    }
    return total;
  }

  return {
    archiveBackfillStorage: 'd1',
    maxArchiveVideos: MAX_ARCHIVE_VIDEOS,
    async targets() {
      const rows = await readRows(binding, targetsSql, [MAX_TARGETS + 1], { maxRows: MAX_TARGETS + 1, maxBytes: 1048576 });
      if (rows.length > MAX_TARGETS) throw new Error('Archive backfill target bound exceeded');
      return rows.map((row): ArchiveBackfillTarget => {
        if (typeof row.platform_channel_id !== 'string' || typeof row.slug !== 'string' || typeof row.display_name !== 'string') throw new Error('Invalid archive backfill target');
        return { linkId: uuid(row.link_id), channelId: uuid(row.channel_id), platformChannelId: row.platform_channel_id, slug: row.slug, displayName: row.display_name };
      });
    },
    async applyArchive(args) {
      if (args.platform !== 'youtube' || args.skipOrphanReconciliation !== true) throw new Error('Archive backfill applies YouTube archives without orphan reconciliation only');
      uuid(args.channelId);
      if (!Array.isArray(args.streams) || args.streams.length > MAX_ARCHIVE_VIDEOS) {
        throw new Error(`An archive of more than ${MAX_ARCHIVE_VIDEOS} streams does not fit one atomic apply`);
      }
      // Prepare everything first: a stream the writer would refuse stops the
      // channel before any of its commands is sent.
      const issuedAt = new Date();
      const prepared = await commands(args, issuedAt);
      // One command is already one atomic batch with its own receipt.
      if (prepared.length === 1) return withD1YouTubeCommit(COMMIT_TIMEOUT_MS, () => applyChannelSnapshot(binding, prepared[0]!));
      const operation = crypto.randomUUID();
      await stage(operation, args.channelId, prepared, stamp(issuedAt.valueOf() + RECEIPT_TTL_MS));
      return apply(operation, prepared);
    },
  };
}
