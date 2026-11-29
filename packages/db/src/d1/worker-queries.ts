import type {AnyD1Database} from 'drizzle-orm/d1';
import type {Platform} from '../schema';
import {isYoutubeWebsubTopic, WEBSUB_LEASE_SECONDS, WEBSUB_VERIFY_WINDOW_MS} from '../websub';
import {encodeJsonb} from './values';
import {decodeYouTubeQuotaBudget, youtubeQuotaBudgetStatement} from './youtube-quota';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const clock = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const time = (value: string, modifier: string) => `(strftime('%Y-%m-%dT%H:%M:%f',${value},'${modifier}')||'000Z')`;
function identityText(value: string): string {
  if (typeof value !== 'string' || !value || new TextEncoder().encode(value).byteLength > 4096) throw new Error('Invalid platform identity');
  encodeJsonb(value); // Reject NUL and unpaired Unicode as PostgreSQL does.
  return value;
}
function platformName(value: Platform): Platform {
  if (value !== 'youtube' && value !== 'twitch') throw new Error('Invalid platform');
  return value;
}
function timestamp(value: Date | null): string | null {
  if (value === null) return null;
  if (!(value instanceof Date) || !Number.isFinite(value.valueOf())) throw new Error('Invalid WebSub timestamp');
  const iso = value.toISOString();
  if (!/^\d{4}-/.test(iso) || iso.startsWith('0000-')) throw new Error('WebSub timestamp year out of range');
  return iso.replace(/\.(\d{3})Z$/, '.$1000Z');
}
export interface PollCandidate {
  link_id: string; channel_id: string; platform: Platform; platform_channel_id: string;
  last_polled_at: Date | null; poll_interval_seconds: number; due_count: number;
}

function assertSelectionBound(batch: number, youtubeLimit: number): void {
  if (!Number.isInteger(batch) || batch < 1 || batch > 100 || !Number.isInteger(youtubeLimit) || youtubeLimit < 0 || youtubeLimit > 100) throw new Error('Invalid poll selection bound');
}
const dueLinks = `SELECT l.id AS link_id,l.channel_id,l.platform,l.platform_channel_id,l.last_polled_at,l.poll_interval_seconds,
      row_number() OVER(PARTITION BY l.platform ORDER BY l.last_polled_at NULLS FIRST,l.id) AS platform_rank`;
const dueSource = `
    FROM public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id
    WHERE c.is_active=1 AND c.review_status='approved' AND (l.last_polled_at IS NULL
      OR l.last_polled_at<(strftime('%Y-%m-%dT%H:%M:%f',${clock},'-'||l.poll_interval_seconds||' seconds')||'000Z'))`;

/** Same ranked due queue, before the caller's existing quota pacer allowance.
 * A result is a candidate, not ownership or permission to issue provider HTTP.
 */
export async function selectPollCandidates(binding: Binding, {batch, youtubeLimit}: {batch: number; youtubeLimit: number}): Promise<PollCandidate[]> {
  assertSelectionBound(batch, youtubeLimit);
  const result = await binding.prepare(`WITH due AS (
    ${dueLinks}${dueSource}
  ) SELECT link_id,channel_id,platform,platform_channel_id,last_polled_at,poll_interval_seconds,count(*) OVER() AS due_count
    FROM due WHERE platform<>'youtube' OR platform_rank<=?
    ORDER BY last_polled_at NULLS FIRST,link_id LIMIT ?`).bind(youtubeLimit, batch).all<Omit<PollCandidate, 'last_polled_at'> & {last_polled_at: string | null}>();
  if (!result.success || !Array.isArray(result.results) || result.results.length > batch) throw new Error('Unknown poll selection result');
  return result.results.map((row: Omit<PollCandidate, 'last_polled_at'> & {last_polled_at: string | null}) => ({...row, last_polled_at: row.last_polled_at === null ? null : new Date(row.last_polled_at)}));
}

export async function findChannelByPlatformId(binding: Binding, platform: Platform, channelId: string): Promise<{channelId: string; linkId: string} | null> {
  const response = await binding.prepare('SELECT channel_id AS channelId,id AS linkId FROM public__channel_platform_link WHERE platform=? AND platform_channel_id=? LIMIT 1')
    .bind(platformName(platform), identityText(channelId)).all<{channelId: string; linkId: string}>();
  if (!response.success || !Array.isArray(response.results) || response.results.length > 1) throw new Error('Unknown channel lookup result');
  return response.results[0] ?? null;
}

/** Call only after the existing callback signature/channel checks. Null is a
 * confirmed duplicate; an unknown response propagates and never authorizes HTTP.
 */
export async function enqueueWebsubEvent(binding: Binding, event: {
  platform: Platform; platformChannelId: string; platformVideoId: string; publishedAt: Date | null; processed: boolean;
}): Promise<string | null> {
  if (typeof event.processed !== 'boolean') throw new Error('Invalid WebSub processing state');
  const response = await binding.prepare(`INSERT INTO public__websub_event(platform,platform_channel_id,platform_video_id,published_at,received_at,processed_at)
    VALUES(?,?,?,?,${clock},CASE WHEN ? THEN ${clock} ELSE NULL END) ON CONFLICT DO NOTHING RETURNING id`)
    .bind(platformName(event.platform), identityText(event.platformChannelId), identityText(event.platformVideoId), timestamp(event.publishedAt), event.processed ? 1 : 0).all<{id: string}>();
  if (!response.success || !Array.isArray(response.results) || response.results.length > 1 || (!response.results.length && response.meta?.changes !== 0)) throw new Error('Unknown WebSub enqueue outcome');
  return response.results[0]?.id ?? null;
}

const drainCandidates = `SELECT e.id,l.id AS link_id,cc.id AS clip_id FROM public__websub_event e
  LEFT JOIN public__channel_platform_link l ON l.platform=e.platform AND l.platform_channel_id=e.platform_channel_id
  LEFT JOIN public__clip_channel cc ON cc.platform=e.platform AND cc.platform_channel_id=e.platform_channel_id AND cc.review_status='approved'
  WHERE e.processed_at IS NULL AND (l.id IS NOT NULL OR (e.received_at<${time(clock, '-30 minutes')} AND l.id IS NULL AND cc.id IS NULL))
  ORDER BY e.received_at,e.id LIMIT 50`;
/** Both statements share one transaction. Every settled stream-owned event
 * was already eligible for its nudge; an orphan crossing the grace boundary
 * between statements needs no nudge. Clip-owned events stay pending.
 */
export async function drainStreamWebsubEvents(binding: Binding): Promise<{nudged: number; settled: number}> {
  return drainReceipt(await binding.batch(drainStatements(binding)));
}
function drainStatements(binding: Binding) {
  return [
    binding.prepare(`UPDATE public__channel_platform_link SET last_polled_at=NULL
      WHERE last_polled_at IS NOT NULL AND id IN (SELECT link_id FROM (${drainCandidates}))`),
    binding.prepare(`UPDATE public__websub_event SET processed_at=${clock}
      WHERE id IN (SELECT id FROM (${drainCandidates}) WHERE clip_id IS NULL)`),
  ];
}
function drainReceipt(results: Array<{success?: boolean; meta?: {changes?: number}}>): {nudged: number; settled: number} {
  if (results.length !== 2 || results.some(r => !r.success || !Number.isInteger(r.meta?.changes) || r.meta!.changes! < 0 || r.meta!.changes! > 50)) throw new Error('Unknown WebSub drain outcome');
  return {nudged: results[0]!.meta!.changes!, settled: results[1]!.meta!.changes!};
}

/** A candidate-pool row: its platform's due rank and due count, and every
 * platform's due total, before the pacer. */
export interface PollPoolRow extends Omit<PollCandidate, 'due_count'> { platform_rank: number; platform_due: number; due_total: number }
type PoolWire = Omit<PollPoolRow, 'last_polled_at'> & {last_polled_at: string | null};
const POOL_COLUMNS = ['link_id', 'channel_id', 'platform', 'platform_channel_id', 'last_polled_at', 'poll_interval_seconds', 'platform_rank', 'platform_due', 'due_total'] as const;

/** Worker request budget (R4): the WebSub drain, the YouTube quota read and a
 * candidate pool in one batch, one transaction, in the order the separate
 * calls ran. The pool is each platform's top `batch` due links, which holds
 * every row selectPollCandidates could return for any YouTube limit, so
 * pickPollCandidates applies the pacer locally. An empty due set still answers
 * one all-NULL anchor row, so a missing result is never read as nothing due.
 * An unknown receipt fails the tick and authorizes nothing; it is never resent.
 */
export async function openPollTick(binding: Binding, {batch, usageDate}: {batch: number; usageDate: string}) {
  assertSelectionBound(batch, 0);
  const results = await binding.batch([
    ...drainStatements(binding),
    youtubeQuotaBudgetStatement(binding, usageDate),
    // One reference to `due`, so one clock; the one-row anchor LEFT JOIN answers an all-NULL row when nothing is due.
    binding.prepare(`WITH due AS (
    ${dueLinks},
      count(*) OVER(PARTITION BY l.platform) AS platform_due,count(*) OVER() AS due_total${dueSource}
  ) SELECT d.link_id,d.channel_id,d.platform,d.platform_channel_id,d.last_polled_at,d.poll_interval_seconds,d.platform_rank,d.platform_due,d.due_total
    FROM (SELECT 1) anchor LEFT JOIN due d ON d.platform_rank<=? ORDER BY d.last_polled_at NULLS FIRST,d.link_id LIMIT ?`).bind(batch, 2 * batch),
  ]) as Array<{success?: boolean; meta?: {changes?: number}; results?: unknown[]}>;
  if (results.length !== 4) throw new Error('Unknown poll tick outcome');
  const drained = drainReceipt(results.slice(0, 2));
  const [quota, pool] = [results[2]!, results[3]!];
  if (!quota.success || !Array.isArray(quota.results) || quota.results.length > 1
    || !pool.success || !Array.isArray(pool.results) || pool.results.length < 1 || pool.results.length > 2 * batch) throw new Error('Unknown poll tick outcome');
  const rows = pool.results as Array<Record<string, unknown> | null>;
  const isAnchor = (row: Record<string, unknown> | null) => !!row && POOL_COLUMNS.every(column => row[column] === null);
  // Only a lone anchor is an empty due set; one beside real rows is no pool at all.
  if (rows.length === 1 && isAnchor(rows[0]!)) return {drained, quota: decodeYouTubeQuotaBudget(quota.results[0]), pool: [] as PollPoolRow[]};
  if (rows.some(row => !row || row.link_id === null)) throw new Error('Unknown poll tick outcome');
  return {
    drained,
    quota: decodeYouTubeQuotaBudget(quota.results[0]),
    pool: (rows as unknown as PoolWire[]).map(row => ({...row, last_polled_at: row.last_polled_at === null ? null : new Date(row.last_polled_at)})),
  };
}

/** selectPollCandidates over a prelude pool, exactly: YouTube rows up to the
 * pacer's limit, the first `batch` in due order, and the same due count. A
 * malformed or incomplete pool is refused rather than selected from. An empty
 * pool is complete only as openPollTick returns it (from its anchor row).
 */
export function pickPollCandidates(pool: PollPoolRow[], {batch, youtubeLimit}: {batch: number; youtubeLimit: number}): PollCandidate[] {
  assertSelectionBound(batch, youtubeLimit);
  if (!Array.isArray(pool) || pool.length > 2 * batch) throw new Error('Unknown poll selection result');
  const due = new Map<Platform, number>(), ranks = new Map<Platform, number>();
  const total = pool[0]?.due_total;
  for (const row of pool) {
    if (!row || (row.platform !== 'youtube' && row.platform !== 'twitch') || !Number.isInteger(row.platform_rank) || !Number.isInteger(row.platform_due)
      || row.platform_rank !== (ranks.get(row.platform) ?? 0) + 1 || row.platform_rank > batch || row.platform_due < row.platform_rank
      || (due.has(row.platform) && due.get(row.platform) !== row.platform_due)
      || !Number.isInteger(row.due_total) || row.due_total !== total) throw new Error('Unknown poll selection result');
    ranks.set(row.platform, row.platform_rank);
    due.set(row.platform, row.platform_due);
  }
  // Each platform's ranks 1..min(due, batch) must all be present, and the
  // platforms present must account for every due link: a platform dropped
  // whole leaves no row of its own to say it was due.
  for (const [platform, count] of due) if (ranks.get(platform) !== Math.min(count, batch)) throw new Error('Unknown poll selection result');
  if (pool.length && [...due.values()].reduce((sum, count) => sum + count, 0) !== total) throw new Error('Unknown poll selection result');
  const dueCount = (due.get('twitch') ?? 0) + Math.min(due.get('youtube') ?? 0, youtubeLimit);
  return pool.filter(row => row.platform !== 'youtube' || row.platform_rank <= youtubeLimit).slice(0, batch).map(row => ({
    link_id: row.link_id, channel_id: row.channel_id, platform: row.platform, platform_channel_id: row.platform_channel_id,
    last_polled_at: row.last_polled_at, poll_interval_seconds: row.poll_interval_seconds, due_count: dueCount,
  }));
}

/** Only the subscribe leg may call this. The route keeps its required 200
 * challenge echo even when recording is denied/unavailable, and rejects an
 * unsubscribe before any database access. The hub's unauthenticated duration
 * remains clamped to the shared request ceiling.
 */
export async function verifyWebsubSubscription(binding: Binding, input: {
  kind: 'youtube' | 'clips'; channelId: string; topic: string; leaseSecondsRaw: string | null;
}): Promise<boolean> {
  identityText(input.channelId);
  if (!['youtube', 'clips'].includes(input.kind) || !isYoutubeWebsubTopic(input.topic, input.channelId)) throw new Error('Invalid WebSub verification identity/topic');
  if (input.leaseSecondsRaw !== null && typeof input.leaseSecondsRaw !== 'string') throw new Error('Invalid WebSub lease');
  const raw = (input.leaseSecondsRaw ?? '').trim();
  const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const seconds = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, WEBSUB_LEASE_SECONDS) : null;
  const table = input.kind === 'youtube' ? 'public__channel_platform_link' : 'public__clip_channel';
  const eligible = `platform='youtube' AND platform_channel_id=? ${input.kind === 'clips' ? "AND review_status='approved'" : ''}
    AND websub_subscribe_attempted_at IS NOT NULL AND websub_subscribe_attempted_at>=${time(clock, `-${WEBSUB_VERIFY_WINDOW_MS / 1000} seconds`)}`;
  // Keep eligibility, lease and topic in one statement. Repeating the time
  // predicate in separate batch statements can cross the solicitation deadline
  // and commit only the first write. The private trigger clears its command fields.
  const response = await binding.prepare(`INSERT INTO public__websub_subscription(callback_kind,platform_channel_id,topic,verified_at,__recording,__lease_expires)
    SELECT ?,?,?,${clock},1,CASE WHEN ? IS NULL THEN NULL ELSE (strftime('%Y-%m-%dT%H:%M:%f',${clock},'+'||?||' seconds')||'000Z') END
    WHERE EXISTS(SELECT 1 FROM ${table} WHERE ${eligible})
    ON CONFLICT(callback_kind,platform_channel_id) DO UPDATE SET topic=excluded.topic,verified_at=excluded.verified_at,
      __recording=1,__lease_expires=excluded.__lease_expires RETURNING callback_kind`)
    .bind(input.kind, input.channelId, input.topic, seconds, seconds, input.channelId).all<{callback_kind: string}>();
  if (!response.success || !Array.isArray(response.results) || response.results.length > 1 ||
      (!response.results.length && response.meta?.changes !== 0)) throw new Error('Unknown WebSub verification outcome');
  if (response.results.length && response.results[0]!.callback_kind !== input.kind) throw new Error('Invalid WebSub verification receipt');
  return response.results.length === 1;
}
