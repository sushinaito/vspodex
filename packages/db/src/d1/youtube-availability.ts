import type { AnyD1Database } from 'drizzle-orm/d1';

/**
 * Members-only flag on YouTube rows (is_members_only), D1 only.
 *
 * Raw functions: each takes the binding, issues at most one read, one atomic
 * statement or one atomic batch, never retries and runs no I/O at import time.
 * The worker store wraps every call in withD1YouTubeCommit. Input is validated
 * before any statement; an unexpected receipt throws "Unknown members-only
 * <op> acknowledgement; do not retry". Every public__stream query names its
 * index (no ANALYZE stats on D1) and spells a partial-index predicate exactly
 * as the index defines it; the public__worker_job_run reads and the trip-marker
 * mark and clear go by its job_name key. The flag writes never touch updated_at (the
 * 6-hour backoff of visible scheduled rows), and no trigger on public__stream
 * reacts to is_members_only.
 */
type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
type Row = Record<string, unknown>;

export type MembersPhase = 'scheduled' | 'live' | 'ended';
export const MEMBERS_EVENT_WINDOWS = {
  scheduledCreatedFromMs: 3 * 3_600_000, scheduledCreatedToMs: 30 * 60_000, // created_at between now-3h and now-30min
  liveStartedFromMs: 3 * 3_600_000, liveStartedToMs: 5 * 60_000, // actual_start_at between now-3h and now-5min
  endedFromMs: 4 * 3_600_000, endedToMs: 3_600_000, // actual_end_at between now-4h and now-1h
} as const;
export const MEMBERS_EVENT_CANDIDATE_LIMIT = 300;
export const MEMBERS_FLAGGED_LIMIT = 500;
export const YOUTUBE_AVAILABILITY_DAILY_JOB = 'youtube-availability-daily';
/** The public__worker_job_run row that holds the lane's breaker-trip markers (no DDL): the JSON state
 *  {"v":1,"links":{<linkId>:{"at","until","reason"}}} as its last_error text. It is no scheduled job, and the daily
 *  job's row is never touched. */
export const YOUTUBE_AVAILABILITY_TRIP_STATE = 'youtube-availability-trips';
/** A mark keeps at most this many markers (about 110 bytes each), the latest to expire; links are at most 100. */
export const MEMBERS_TRIP_MARKERS_MAX = 100;
export type MembersTripReason = 'total' | 'no_published_at' | 'ratio';
export interface MembersTripMarker { at: number; until: number; reason: MembersTripReason }
const TRIP_REASONS: readonly string[] = ['total', 'no_published_at', 'ratio'];
const LINK_LIMIT = 100;
const PAGE_LIMIT = 50;
const CLEAR_LIMIT = 3;

export interface MembersEventCandidate {
  rowId: string; channelId: string; linkId: string;
  /** The link's UC id; it is passed to fetchMembersPage. */
  platformChannelId: string;
  platformVideoId: string; phase: MembersPhase;
}
export interface MembersLink { linkId: string; channelId: string; channelSlug: string; platformChannelId: string }
export interface MembersPageMatch { rowId: string; platformVideoId: string; isMembersOnly: boolean }
export interface FlaggedMembersRow { rowId: string; platformVideoId: string; createdAt: string }
export interface AvailabilityDailyJobState { status: 'running' | 'ok' | 'failed' | null; startedAt: string | null; finishedAt: string | null }

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;
const stampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const phases: readonly string[] = ['live', 'scheduled', 'ended'];
const jobStatuses: readonly string[] = ['running', 'ok', 'failed'];

function invalid(op: string): never { throw new Error(`Invalid members-only ${op} input`); }
function unknown(op: string): never { throw new Error(`Unknown members-only ${op} acknowledgement; do not retry`); }
const isUuid = (v: unknown): v is string => typeof v === 'string' && uuid.test(v);
const isStamp = (v: unknown): v is string => typeof v === 'string' && stampPattern.test(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function channel(op: string, channelId: unknown): string {
  if (!isUuid(channelId)) invalid(op);
  return channelId;
}
function stampArg(op: string, value: unknown): string {
  if (!isStamp(value)) invalid(op);
  return value;
}
function videoIds(op: string, ids: readonly unknown[]): string[] {
  if (!Array.isArray(ids) || ids.length > PAGE_LIMIT
    || ids.some(v => typeof v !== 'string' || !videoIdPattern.test(v)) || new Set(ids).size !== ids.length) invalid(op);
  return [...ids] as string[];
}
/** The app-supplied 27-character D1 stamp of a millisecond time. */
function windowStamp(op: string, ms: number): string {
  const date = new Date(ms);
  if (!Number.isFinite(date.valueOf())) invalid(op);
  const value = date.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
  if (!stampPattern.test(value)) invalid(op);
  return value;
}

async function read(op: string, binding: Binding, sql: string, params: readonly unknown[], max: number): Promise<Row[]> {
  const result = await binding.prepare(sql).bind(...params).all<Row>();
  const rows: unknown = result?.results;
  if (!result || result.success !== true || !Array.isArray(rows) || rows.length > max
    || rows.some((r: unknown) => r === null || typeof r !== 'object')) unknown(op);
  return rows as Row[];
}

/** One batch [UPDATE … RETURNING id,platform_video_id; SELECT changes()]. meta.changes
 * includes trigger writes, so the direct count is the changes() row, and the
 * RETURNING array must match it (a truncated array is not a receipt). */
async function mutate(op: string, binding: Binding, sql: string, params: readonly unknown[], limit: number): Promise<Row[]> {
  const response = await binding.batch<Row>([binding.prepare(sql).bind(...params), binding.prepare('SELECT changes() AS affected_count')]);
  if (!Array.isArray(response) || response.length !== 2
    || response.some((r: { success?: unknown; results?: unknown } | null) => !r || r.success !== true || !Array.isArray(r.results))) unknown(op);
  const [mutation, receipt] = response as [typeof response[number], typeof response[number]];
  const changed = mutation.results as Row[], receipts = receipt.results as Row[];
  const count = changed.length, total = mutation.meta?.changes;
  if (count > limit || typeof total !== 'number' || !Number.isSafeInteger(total) || total < count
    || receipts.length !== 1 || receipts[0]?.affected_count !== count) unknown(op);
  if (changed.some((r: Row | null) => !r || !isUuid(r.id) || typeof r.platform_video_id !== 'string')
    || new Set(changed.map((r: Row) => r.id)).size !== changed.length) unknown(op);
  return changed;
}

// The event phases, one UNION ALL branch each, every branch on its own index:
// live rows by status, scheduled rows by created_at (status_scheduled_idx with
// status='scheduled' would walk every hidden no-show ever), ended rows by the
// partial end-time index. CROSS JOIN keeps the stream branch as the outer loop.
// ?1=now-3h ?2=now-30m (created_at), ?3=now-3h ?4=now-5m (actual_start_at), ?5=now-4h ?6=now-1h (actual_end_at)
const EVENT_CANDIDATES = `SELECT rowId,channelId,linkId,platformChannelId,platformVideoId,phase FROM (
 SELECT s.id rowId,s.channel_id channelId,l.id linkId,l.platform_channel_id platformChannelId,s.platform_video_id platformVideoId,'live' phase,0 rank
  FROM public__stream s INDEXED BY public__stream_status_scheduled_idx
  CROSS JOIN public__channel c ON c.id=s.channel_id
  CROSS JOIN public__channel_platform_link l INDEXED BY public__channel_platform_link_channel_id_idx ON l.channel_id=s.channel_id
  WHERE s.status='live' AND s.actual_start_at>=?3 AND s.actual_start_at<=?4
   AND s.platform='youtube' AND s.is_hidden=0 AND s.is_members_only=0
   AND c.is_active=1 AND c.review_status='approved' AND l.platform='youtube'
 UNION ALL
 SELECT s.id,s.channel_id,l.id,l.platform_channel_id,s.platform_video_id,'scheduled',1
  FROM public__stream s INDEXED BY public__stream_created_at_id_idx
  CROSS JOIN public__channel c ON c.id=s.channel_id
  CROSS JOIN public__channel_platform_link l INDEXED BY public__channel_platform_link_channel_id_idx ON l.channel_id=s.channel_id
  WHERE s.created_at>=?1 AND s.created_at<=?2 AND s.status='scheduled'
   AND s.platform='youtube' AND s.is_hidden=0 AND s.is_members_only=0
   AND c.is_active=1 AND c.review_status='approved' AND l.platform='youtube'
 UNION ALL
 SELECT s.id,s.channel_id,l.id,l.platform_channel_id,s.platform_video_id,'ended',2
  FROM public__stream s INDEXED BY public__stream_ended_recent_idx
  CROSS JOIN public__channel c ON c.id=s.channel_id
  CROSS JOIN public__channel_platform_link l INDEXED BY public__channel_platform_link_channel_id_idx ON l.channel_id=s.channel_id
  WHERE s.status='ended' AND s.is_hidden=false AND s.actual_end_at>=?5 AND s.actual_end_at<=?6
   AND s.platform='youtube' AND s.is_members_only=0
   AND c.is_active=1 AND c.review_status='approved' AND l.platform='youtube'
) ORDER BY rank,rowId,linkId LIMIT ${MEMBERS_EVENT_CANDIDATE_LIMIT}`;

const LINKS = `SELECT l.id linkId,l.channel_id channelId,c.slug channelSlug,l.platform_channel_id platformChannelId
 FROM public__channel_platform_link l CROSS JOIN public__channel c ON c.id=l.channel_id
 WHERE l.platform='youtube' AND c.is_active=1 AND c.review_status='approved' ORDER BY l.id LIMIT ${LINK_LIMIT + 1}`;

// ?1=channelId ?2=JSON array of video ids. One unique-key lookup per id.
const MATCH = `SELECT s.id rowId,s.platform_video_id platformVideoId,s.is_members_only isMembersOnly
 FROM json_each(?2) j CROSS JOIN public__stream s INDEXED BY public__stream_platform_video_unique
  ON s.platform='youtube' AND s.platform_video_id=j.value
 WHERE s.channel_id=?1`;

// ?1=channelId ?2=sinceStamp. The second arm reads the channel's start-time anchor index from the stamp on:
// public__stream_channel_status_idx (channel_id,status) would read every hidden no-show of the channel, a
// set that only grows. A schedule or a live anchored before the stamp is not on the page anyway, and
// leaving it out only makes S smaller, so the breaker trips sooner (fail safe).
const SPAN = `SELECT (SELECT count(*) FROM public__stream s INDEXED BY public__stream_ended_archive_idx
          WHERE s.channel_id=?1 AND s.status='ended' AND s.is_hidden=false AND s.actual_end_at>=?2 AND s.platform='youtube')
     + (SELECT count(*) FROM public__stream s INDEXED BY app_worker_stream_channel_anchor
          WHERE s.channel_id=?1 AND coalesce(s.actual_start_at,s.scheduled_start_at,s.created_at)>=?2
           AND s.status IN('scheduled','live') AND s.platform='youtube' AND s.is_hidden=0) AS n`;

// Trip-marker SQL. The state text is only read through a CASE that checks it first, so text that is not JSON (or
// not version 1 with an object of links) is never an error: a mark replaces it and nothing else holds or clears.
// A link's entry counts only as the lane parses it (parseTrips): an object whose at and until are numbers within
// ±(2^53 - 1) and whose reason is known, in a state whose v is the number 1. D1 binds JS numbers as REAL, so a stored
// stamp is a JSON real; an integer is accepted too.
const TRIP_REASONS_SQL = `('total','no_published_at','ratio')`;
const SAFE = 9_007_199_254_740_991;
const readable = (x: string) => `(CASE WHEN json_valid(${x}) THEN coalesce(json_type(${x},'$.v') IN ('integer','real')
  AND json_extract(${x},'$.v')=1 AND json_type(${x},'$.links')='object',0) ELSE 0 END)`;
/** A JSON number within ±(2^53 - 1) at `path` of `x` (both SQL expressions). */
const safeNumber = (x: string, path: string) =>
  `(json_type(${x},${path}) IN ('integer','real') AND json_extract(${x},${path}) BETWEEN -${SAFE} AND ${SAFE})`;
/** The JSON path of a link's entry: the id is a validated UUID, bound as a parameter. */
const entryPath = (link: string) => `'$.links."' || ${link} || '"'`;
/** 1 when the state holds a live marker for the link: a well-formed entry whose until is after nowMs. */
const liveEntry = (x: string, link: string, nowMs: string) => `(CASE WHEN ${readable(x)} THEN
   CASE WHEN json_type(${x},${entryPath(link)})='object' THEN coalesce(
    ${safeNumber(x, `${entryPath(link)}||'.at'`)} AND ${safeNumber(x, `${entryPath(link)}||'.until'`)}
    AND json_extract(${x},${entryPath(link)}||'.reason') IN ${TRIP_REASONS_SQL} AND json_extract(${x},${entryPath(link)}||'.until')>${nowMs},0)
   ELSE 0 END
  ELSE 0 END)`;

// ?1=channelId ?2=JSON array of video ids ?3=linkId ?4=nowMs. Refuses every id while the link has a live stored trip
// marker, in the same statement: a marker another process saved after the lane read the row still holds the set.
const SET = `UPDATE public__stream SET is_members_only=1
 WHERE id IN (SELECT s.id FROM json_each(?2) j CROSS JOIN public__stream s INDEXED BY public__stream_platform_video_unique
               ON s.platform='youtube' AND s.platform_video_id=j.value WHERE s.channel_id=?1 AND s.is_members_only=0)
  AND NOT EXISTS (SELECT 1 FROM public__worker_job_run t WHERE t.job_name='${YOUTUBE_AVAILABILITY_TRIP_STATE}'
   AND ${liveEntry('t.last_error', '?3', '?4')})
 RETURNING id,platform_video_id`;

// ?1=channelId. Not bounded by its output: channel_status_idx (channel_id,status) has no is_members_only key, so
// this reads every public__stream row of the channel (any platform, status or visibility) and the flagged rows
// again for the sort (3,011 rows_read for a 3,005-row channel with 5 flagged, D1 suite). The lane runs it after a
// complete judged walk of a single-link channel: at most once per link a week, twice on a day with two daily
// claims, plus manual daily runs. A week of walks reads about the stream table once: about 4.6k YouTube rows a day
// (31,946 over 33 links on 2026-11-05, growing about one row per channel a day) plus those channels' Twitch rows.
// An output-bounded partial index (channel_id,created_at,id WHERE platform='youtube' AND is_members_only=1) is
// planned with the stream-availability upgrade: it needs hand-applied DDL on both hosted databases before code
// that names it.
const FLAGGED = `SELECT s.id rowId,s.platform_video_id platformVideoId,s.created_at createdAt
 FROM public__stream s INDEXED BY public__stream_channel_status_idx
 WHERE s.channel_id=?1 AND s.platform='youtube' AND s.is_members_only=1
 ORDER BY s.created_at ASC,s.id ASC LIMIT ${MEMBERS_FLAGGED_LIMIT + 1}`;

// ?1=channelId ?2=JSON array of at most three row ids ?3=cutoffStamp
const CLEAR = `UPDATE public__stream SET is_members_only=0
 WHERE id IN (SELECT value FROM json_each(?2)) AND channel_id=?1 AND platform='youtube' AND is_members_only=1 AND created_at<?3
 RETURNING id,platform_video_id`;

const DAILY_JOB = `SELECT last_status status,last_started_at startedAt,last_finished_at finishedAt
 FROM public__worker_job_run WHERE job_name='${YOUTUBE_AVAILABILITY_DAILY_JOB}'`;

const CLOCK = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
// One primary-key lookup.
const TRIP_STATE = `SELECT last_error state FROM public__worker_job_run WHERE job_name='${YOUTUBE_AVAILABILITY_TRIP_STATE}'`;
// ?1=linkId ?2=at ?3=until ?4=reason ?5=nowMs. One statement that sets the link's entry in whatever the row holds now
// (it inserts the row when there is none): another link's entry, saved by any process, is never lost. The other
// entries are kept when well formed and live, at most MEMBERS_TRIP_MARKERS_MAX - 1, the latest to expire first.
const TRIP_MARK = `INSERT INTO public__worker_job_run (job_name,slot_at,last_started_at,last_finished_at,last_status,last_error,updated_at)
 VALUES ('${YOUTUBE_AVAILABILITY_TRIP_STATE}',${CLOCK},${CLOCK},${CLOCK},'ok',
  json_object('v',1,'links',json_object(?1,json_object('at',?2,'until',?3,'reason',?4))),${CLOCK})
 ON CONFLICT (job_name) DO UPDATE SET
  last_error=json_set(json_object('v',1,'links',json((SELECT json_group_object(k,json(m)) FROM (
    SELECT j.key k,j.value m FROM json_each(CASE WHEN ${readable('public__worker_job_run.last_error')} THEN public__worker_job_run.last_error END,'$.links') j
    WHERE j.key<>?1 AND (CASE WHEN j.type='object' THEN coalesce(${safeNumber('j.value', `'$.at'`)}
     AND ${safeNumber('j.value', `'$.until'`)} AND json_extract(j.value,'$.reason') IN ${TRIP_REASONS_SQL}
     AND json_extract(j.value,'$.until')>?5,0) ELSE 0 END)
    ORDER BY json_extract(j.value,'$.until') DESC,j.key LIMIT ${MEMBERS_TRIP_MARKERS_MAX - 1})))),
   ${entryPath('?1')},json_object('at',?2,'until',?3,'reason',?4)),
  slot_at=excluded.slot_at,last_started_at=excluded.last_started_at,last_finished_at=excluded.last_finished_at,
  last_status='ok',updated_at=excluded.updated_at
 RETURNING last_error state`;
// ?1=linkId ?2=observedAt. Removes the link's entry only while it is the marker the clearing run read (well formed,
// as the lane parses one, and its `at` equals ?2): a marker any process saved again since stays, whichever host's
// clock stamped it. No row returned: nothing was removed.
const TRIP_CLEAR = `UPDATE public__worker_job_run SET last_error=json_remove(last_error,${entryPath('?1')}),
  slot_at=${CLOCK},last_finished_at=${CLOCK},updated_at=${CLOCK}
 WHERE job_name='${YOUTUBE_AVAILABILITY_TRIP_STATE}' AND (CASE WHEN ${readable('last_error')} THEN
   CASE WHEN json_type(last_error,${entryPath('?1')})='object' THEN coalesce(
    ${safeNumber('last_error', `${entryPath('?1')}||'.at'`)} AND ${safeNumber('last_error', `${entryPath('?1')}||'.until'`)}
    AND json_extract(last_error,${entryPath('?1')}||'.reason') IN ${TRIP_REASONS_SQL}
    AND json_extract(last_error,${entryPath('?1')}||'.at')=?2,0)
   ELSE 0 END
  ELSE 0 END)
 RETURNING last_error state`;

/** Visible, unflagged YouTube rows in their phase window, for active, approved channels, one row per YouTube link.
 *  Ordered live, then scheduled, then ended (then rowId, linkId). At most 300 rows. */
export async function selectMembersEventCandidates(binding: Binding, nowMs: number): Promise<MembersEventCandidate[]> {
  const op = 'event-candidates';
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) invalid(op);
  const w = MEMBERS_EVENT_WINDOWS;
  const bounds = [w.scheduledCreatedFromMs, w.scheduledCreatedToMs, w.liveStartedFromMs, w.liveStartedToMs, w.endedFromMs, w.endedToMs]
    .map(offset => windowStamp(op, nowMs - offset));
  const rows = await read(op, binding, EVENT_CANDIDATES, bounds, MEMBERS_EVENT_CANDIDATE_LIMIT);
  return rows.map(r => {
    if (!isUuid(r.rowId) || !isUuid(r.channelId) || !isUuid(r.linkId) || !isText(r.platformChannelId)
      || !isText(r.platformVideoId) || typeof r.phase !== 'string' || !phases.includes(r.phase)) unknown(op);
    return { rowId: r.rowId, channelId: r.channelId, linkId: r.linkId, platformChannelId: r.platformChannelId,
      platformVideoId: r.platformVideoId, phase: r.phase as MembersPhase };
  });
}

/** Every YouTube link of an active, approved channel, ORDER BY l.id. More than 100 throws. */
export async function selectMembersLinks(binding: Binding): Promise<MembersLink[]> {
  const op = 'links';
  const rows = await read(op, binding, LINKS, [], LINK_LIMIT + 1);
  const links = rows.map(r => {
    if (!isUuid(r.linkId) || !isUuid(r.channelId) || !isText(r.channelSlug) || !isText(r.platformChannelId)) unknown(op);
    return { linkId: r.linkId, channelId: r.channelId, channelSlug: r.channelSlug, platformChannelId: r.platformChannelId };
  });
  if (new Set(links.map(l => l.linkId)).size !== links.length) unknown(op);
  if (links.length > LINK_LIMIT) throw new Error(`Members-only lane found more than ${LINK_LIMIT} YouTube links; refusing an unbounded run`);
  return links;
}

/** D1 rows of this channel (platform='youtube') whose video id is on the page. Hidden rows are included. */
export async function matchMembersPage(binding: Binding, channelId: string, ids: readonly string[]): Promise<MembersPageMatch[]> {
  const op = 'match';
  const owner = channel(op, channelId), page = videoIds(op, ids);
  if (!page.length) return [];
  const rows = await read(op, binding, MATCH, [owner, JSON.stringify(page)], page.length);
  const listed = new Set(page);
  const matches = rows.map(r => {
    if (!isUuid(r.rowId) || typeof r.platformVideoId !== 'string' || !listed.has(r.platformVideoId)
      || (r.isMembersOnly !== 0 && r.isMembersOnly !== 1)) unknown(op);
    return { rowId: r.rowId, platformVideoId: r.platformVideoId, isMembersOnly: r.isMembersOnly === 1 };
  });
  if (new Set(matches.map(m => m.rowId)).size !== matches.length
    || new Set(matches.map(m => m.platformVideoId)).size !== matches.length) unknown(op);
  return matches;
}

/** Breaker denominator S: visible ended YouTube rows of the channel with actual_end_at >= sinceStamp,
 *  plus its visible scheduled and live YouTube rows whose coalesce(actual_start_at, scheduled_start_at,
 *  created_at) is >= sinceStamp. Reads are bounded by the span, not by the channel's history. */
export async function countMembersSpan(binding: Binding, channelId: string, sinceStamp: string): Promise<number> {
  const op = 'span';
  const owner = channel(op, channelId), since = stampArg(op, sinceStamp);
  const rows = await read(op, binding, SPAN, [owner, since], 1);
  const n = rows[0]?.n;
  if (rows.length !== 1 || typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) unknown(op);
  return n;
}

/** Sets is_members_only=1 on rows of the channel whose video id is listed and that are currently 0, unless the
 *  link (`linkId`) has a live trip marker stored at `nowMs`: then nothing changes. Returns the changed row ids; an
 *  empty array means nothing changed (idempotent). Never touches updated_at. */
export async function setMembersOnly(binding: Binding, channelId: string, linkId: string, ids: readonly string[], nowMs: number): Promise<string[]> {
  const op = 'set';
  const owner = channel(op, channelId), page = videoIds(op, ids);
  if (!isUuid(linkId) || typeof nowMs !== 'number' || !Number.isFinite(nowMs)) invalid(op);
  if (!page.length) return [];
  const changed = await mutate(op, binding, SET, [owner, JSON.stringify(page), linkId, nowMs], page.length);
  const listed = new Set(page);
  if (changed.some(r => !listed.has(r.platform_video_id as string))) unknown(op);
  return changed.map(r => r.id as string);
}

/** The channel's flagged YouTube rows, oldest created_at first. truncated=true means more than 500 rows;
 *  the lane then treats the walk as unjudged. Reads the channel's whole stream history (every row of the
 *  channel, plus the flagged rows again), not the table: see FLAGGED. */
export async function selectFlaggedMembers(binding: Binding, channelId: string): Promise<{ rows: FlaggedMembersRow[]; truncated: boolean }> {
  const op = 'flagged';
  const owner = channel(op, channelId);
  const rows = (await read(op, binding, FLAGGED, [owner], MEMBERS_FLAGGED_LIMIT + 1)).map(r => {
    if (!isUuid(r.rowId) || !isText(r.platformVideoId) || !isStamp(r.createdAt)) unknown(op);
    return { rowId: r.rowId, platformVideoId: r.platformVideoId, createdAt: r.createdAt };
  });
  if (new Set(rows.map(r => r.rowId)).size !== rows.length) unknown(op);
  return { rows: rows.slice(0, MEMBERS_FLAGGED_LIMIT), truncated: rows.length > MEMBERS_FLAGGED_LIMIT };
}

/** Clears at most 3 listed rows, guarded by channel, platform, is_members_only=1 and created_at < cutoffStamp.
 *  Returns the cleared row ids. */
export async function clearMembersOnly(binding: Binding, channelId: string, rowIds: readonly string[], cutoffStamp: string): Promise<string[]> {
  const op = 'clear';
  const owner = channel(op, channelId), before = stampArg(op, cutoffStamp);
  if (!Array.isArray(rowIds) || rowIds.length > CLEAR_LIMIT || rowIds.some(v => !isUuid(v)) || new Set(rowIds).size !== rowIds.length) invalid(op);
  if (!rowIds.length) return [];
  const changed = await mutate(op, binding, CLEAR, [owner, JSON.stringify(rowIds), before], rowIds.length);
  if (changed.some(r => !rowIds.includes(r.id as string))) unknown(op);
  return changed.map(r => r.id as string);
}

/** The public__worker_job_run row for youtube-availability-daily. No row gives status null. */
export async function readAvailabilityDailyJob(binding: Binding): Promise<AvailabilityDailyJobState> {
  const op = 'daily-job';
  const rows = await read(op, binding, DAILY_JOB, [], 1);
  const r = rows[0];
  if (!r) return { status: null, startedAt: null, finishedAt: null };
  if (typeof r.status !== 'string' || !jobStatuses.includes(r.status) || !isStamp(r.startedAt)
    || (r.finishedAt !== null && !isStamp(r.finishedAt))) unknown(op);
  return { status: r.status as 'running' | 'ok' | 'failed', startedAt: r.startedAt, finishedAt: r.finishedAt as string | null };
}

/** The trip-marker state row's JSON text, null without a row (or with a NULL text). Returned as stored: the lane
 *  parses it, and reads one it cannot parse as empty (the next mark replaces it). */
export async function readMembersTripState(binding: Binding): Promise<{ state: string | null }> {
  const op = 'trip-state';
  const rows = await read(op, binding, TRIP_STATE, [], 1);
  const r = rows[0];
  if (!r) return { state: null };
  if (r.state !== null && typeof r.state !== 'string') unknown(op);
  return { state: r.state as string | null };
}

/** Sets the link's marker in one statement on whatever the row holds (expired and malformed entries dropped, at
 *  most MEMBERS_TRIP_MARKERS_MAX kept) and returns the new state text. */
export async function markMembersTrip(binding: Binding, linkId: string, marker: MembersTripMarker, nowMs: number): Promise<string> {
  const op = 'trip-mark';
  if (!isUuid(linkId) || !marker || typeof marker !== 'object' || !Number.isSafeInteger(marker.at) || !Number.isSafeInteger(marker.until)
    || !(marker.until > marker.at) || typeof marker.reason !== 'string' || !TRIP_REASONS.includes(marker.reason)
    || typeof nowMs !== 'number' || !Number.isFinite(nowMs)) invalid(op);
  const rows = await read(op, binding, TRIP_MARK, [linkId, marker.at, marker.until, marker.reason, nowMs], 1);
  if (rows.length !== 1 || typeof rows[0]?.state !== 'string') unknown(op);
  return rows[0].state as string;
}

/** Removes the link's marker while it is the one the caller read (`observedAt` is its `at`); the new state text, or
 *  null when nothing was removed (no marker, one saved again since, or a state that cannot be read). */
export async function clearMembersTrip(binding: Binding, linkId: string, observedAt: number): Promise<string | null> {
  const op = 'trip-clear';
  if (!isUuid(linkId) || typeof observedAt !== 'number' || !Number.isFinite(observedAt)) invalid(op);
  const rows = await read(op, binding, TRIP_CLEAR, [linkId, observedAt], 1);
  if (rows.length === 0) return null;
  if (typeof rows[0]?.state !== 'string') unknown(op);
  return rows[0].state as string;
}
