/**
 * Members-only tags from the channel's UUMO playlist (design 2026-11-05 §2 and §4,
 * contract-pr1 §2.3). One instance per process, composed in createD1PollRuntime and
 * shared by the poll loop's 30-minute event runs, the 19:30 UTC daily job and the
 * youtube-availability CLI. PostgreSQL never schedules it.
 *
 * What it writes: `public__stream.is_members_only` only, plus its own trip-marker row (below):
 * - **Set** a row when a fetched UUMO page lists its video id and the page passes the breaker, unless the
 *   channel would pass 200 new flags (a run's total; the backfill's total across resumed runs: each set call's
 *   video ids are saved in the cursor as `pending` before it is sent, so a call whose acknowledgement never came
 *   stays reserved, and a resumed run neither loses it nor counts it twice). Each set is logged per row
 *   ("availability: members set").
 * - **Page-1 runs** (event runs, and the daily run's page 1 of links outside the day's walk slice) judge and set
 *   page 1 alone, unless the link carries a trip marker: then its page 1 is still read and judged, but nothing is
 *   set (tripLatched counts the looks that had something to set).
 * - A **walk** (the daily slice, every backfill link) stages its sets from page 1 on and writes them, at most 50
 *   video ids a call, only when the whole walk passed within this invocation: its last page within 20 pages, no
 *   breaker trip or cap, no anomaly, token problem, error or interruption, and the ratio checked once more on
 *   its final totals. Otherwise the walk writes nothing. A backfill link starts only when the units left cover a
 *   whole walk (20), so it is judged in one invocation or not at all, and one a transient error or an
 *   interruption cut short is walked again from page 1 next run. A walk with more than 200 fresh matches caps
 *   and writes nothing; page-1 runs flag only page 1, so a channel with more than 200 unflagged matches past
 *   page 1 (none today; the largest UUMO seen is 189) never gets the rest set automatically.
 * - **Trip markers.** A walk's verdict that a page-1 run cannot reach again, a ratio or no_published_at trip on page
 *   2 or later or on the walk's final totals, marks the link for 14 days in one public__worker_job_run state row (no
 *   DDL; YOUTUBE_AVAILABILITY_TRIP_STATE in @tsukimi/db/d1). A page-1 trip (page 1 is judged again by every page-1
 *   run) and any 'total' trip (one answer contradicted itself) are that run's verdict only. A mark or a clear is one
 *   statement that changes only its link's entry in whatever the row holds, so no other process's save can drop it.
 *   The set statement itself refuses every id of a link whose stored marker is live: a marker another process (the
 *   CLI, or a second daemon during a deploy) saves while a run is under way holds that run's sets too, and a refused
 *   set counts as tripLatched. The row is read once a run, just before its first fetch (a run that fetches nothing
 *   reads nothing), and again after any set that changed fewer rows than it sent (a refusal, or rows another process
 *   flagged first) or a clear that removed nothing. At most 100 markers are kept, the latest to expire; links are at
 *   most 100, and a removed link's marker lapses with its 14 days. Only a complete walk releases a
 *   marked link: one that passes, matched D1 rows and passed a ratio check on its final totals, and listed exactly
 *   page 1's totalResults. It clears the marker and then writes its sets. Only the marker the run's copy held just
 *   before it fetched that link's page 1 can be cleared: one the copy did not hold then (saved after the run's last
 *   read, whether learned later through another link's write or never seen) stays, and the set statement then
 *   refuses the walk's sets; the link's next complete walk, or the 14 days, releases it. A passing walk short of that count (or
 *   without one) writes nothing and keeps the marker. A mark that fails ends the run, and this process keeps the
 *   marker: it holds the link's page-1 sets, and the next run saves a fresh mark (a new stamp and 14 days) before its
 *   first fetch (a CLI run that ends this way leaves its backfill link unfinished).
 *   Writes: one per walk-level trip, one per clear; a dry run writes none and judges against the run's copy only.
 * - **One YouTube link per channel.** The span S counts every YouTube row of the channel and a row does not
 *   record its link, so a link of a channel with more than one YouTube link (or an unknown count) is skipped
 *   before any fetch in every mode ("availability: link skipped", reason multi_link; multiLinkSkipped).
 * - **Ratio breaker** (P1 never ran, so it is the guard against uploads-like answers).
 *   Before any set it compares the link's running totals for this run, M = D1 rows
 *   matched on its pages so far and the oldest videoPublishedAt among them, with S =
 *   spanCount(oldest): it trips unless M <= 0.6·S, whatever M is, and trips when no page
 *   carried a publish time. A page that lists 6 or more D1 rows and no publish time trips
 *   even with nothing to set, and so does, before any read, a page that lists more items
 *   than its own totalResults or takes the walk past page 1's (reason 'total'). A trip
 *   ends the link's look for the run; in a walk it drops the sets staged so far.
 * - **Clear** only after a complete daily walk of one link's playlist: no next page
 *   within 20 pages, at least one item, totalResults present and equal to the count
 *   (until a probe line shows the API key gets it, a walk without it is unjudged; a count
 *   below it, such as a privated video still counted, stops the clears, and for a marked
 *   link the walk's sets too), no anomaly
 *   or token problem on the way, and the channel has that one YouTube link. Then at most 3
 *   flagged rows that are absent from every page and older than 24 h, oldest first. Reading
 *   the flagged rows walks that channel's whole stream history (see FLAGGED in
 *   @tsukimi/db/d1): at most once per link a week, twice on a day with two daily claims,
 *   plus manual daily runs; about 4.6k YouTube rows a day plus those channels' Twitch rows.
 * - A 404 or 403 playlistItemsNotAccessible caches the link as "no members" for 24 h
 *   and writes nothing.
 * - **YOUTUBE_AVAILABILITY** is read at the start of every run: unset, '' or 'on' runs;
 *   'dry-run' forces a dry run; 'off', or any other value, skips the run before any read
 *   (skipped: 'disabled'). A Render env change stops the lane without a release.
 *
 * Budget: every run passes the gate first (quota mode 'normal' and background usage
 * under 0.75 of the background limit, and the quota latch on the Pacific day the refused
 * request started on), each fetchMembersPage attempt counts one unit against `maxUnits`,
 * the event lane takes at most 8 links a run, its first run waits 30 minutes (+0-5 min
 * jitter) after the loop starts and later runs 30 minutes after each start, and every run
 * is single flight on the process's one promise chain. Errors never escape: a run resolves
 * with `ended` set, logged to the console only. A key- or project-level 401/403 (or a second
 * link refused in the same run) ends the run; one link's 403 and a network failure after
 * dispatch back that link off.
 *
 * Per Pacific day of L hours that is cadence × per-run caps, not a durable counter. Event runs
 * spend at most 8 × (2L + 1) units (a run's 120 s tail charged past midnight and one deploy's
 * few-minute overlap of two processes add one run between them): 376/392/408 on 23/24/25-hour
 * days. The daily job spends at most 150 units a claim, and serve.ts never retakes its slot
 * within 24 hours, so one Pacific day holds at most 2 claims (the second only after a first boot
 * or an outage of 11.5 h or more). Ceiling 676/692/708 units across the three scenarios. The shared 0.75
 * background gate is the hard stop; manual CLI runs (at most 300 units each, refused without
 * headroom) come on top.
 */
import { PlatformError, isYouTubeMembersPageToken, youtubeAdapter, youtubeQuotaDay, type YouTubeAdapter } from '@tsukimi/platform';
import {
  MEMBERS_EVENT_CANDIDATE_LIMIT,
  type AvailabilityDailyJobState,
  type FlaggedMembersRow,
  type MembersEventCandidate,
  type MembersLink,
  type MembersPageMatch,
  type MembersTripMarker,
  type MembersTripReason,
} from '@tsukimi/db/d1';
import { log as defaultLog } from './log';
import type { QuotaSnapshot } from './quota';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const AVAILABILITY_BOOT_DELAY_MS = 30 * MIN;
export const AVAILABILITY_BOOT_JITTER_MS = 5 * MIN;
export const AVAILABILITY_EVENT_INTERVAL_MS = 30 * MIN;
export const AVAILABILITY_EVENT_DEADLINE_MS = 120_000;
/** Bounds the daily run. Its slot is never retaken within 24 hours (serve.ts), and the CLI treats a 'running'
 *  row older than 90 minutes as a dead process's. */
export const AVAILABILITY_DAILY_DEADLINE_MS = 15 * MIN;
export const EVENT_MAX_LINKS = 8;
/** A page that lists this many D1 rows and carries no videoPublishedAt trips the breaker even with nothing to set. */
export const BREAKER_MIN_MATCHES = 6;
/** Every set needs the link's matches so far this run to be at most this share of the channel's span. */
export const BREAKER_RATIO = 0.6;
export const BREAKER_LOG_INTERVAL_MS = HOUR;
export const NO_MEMBERS_TTL_MS = DAY;
export const BACKOFF_BASE_MS = 30 * MIN;
export const BACKOFF_MAX_MS = 6 * HOUR;
export const GATE_BACKGROUND_RATIO = 0.75;
export const WALK_GROUPS = 7;
export const WALK_MAX_PAGES = 20;
export const CLEAR_MIN_AGE_MS = DAY;
export const MAX_CLEARS_PER_CHANNEL_PER_RUN = 3;
export const MAX_NEW_FLAGS_PER_CHANNEL_PER_RUN = 200;
export const MAX_UNITS_LIMIT = 300;
/** A walk-level trip holds the link's page-1 sets this long, or until a later complete passing walk (the daily
 *  slice or a backfill) clears it. */
export const TRIP_MARKER_TTL_MS = 14 * DAY;
const MEMBERS_PAGE_MAX_ITEMS = 50;

export type AvailabilityMode = 'event' | 'daily' | 'backfill-members';
export const DEFAULT_MAX_UNITS: Readonly<Record<AvailabilityMode, number>> = { event: EVENT_MAX_LINKS, daily: 150, 'backfill-members': 150 };

export interface YouTubeAvailabilityStore {
  selectEventCandidates(nowMs: number, signal?: AbortSignal): Promise<MembersEventCandidate[]>;
  selectLinks(signal?: AbortSignal): Promise<MembersLink[]>;
  matchPage(channelId: string, videoIds: readonly string[], signal?: AbortSignal): Promise<MembersPageMatch[]>;
  spanCount(channelId: string, sinceStamp: string, signal?: AbortSignal): Promise<number>;
  /** Sets the listed ids of the channel that are unflagged, unless the link has a live stored trip marker at nowMs
   *  (checked in the same statement): then nothing changes. The changed row ids. */
  setMembers(channelId: string, linkId: string, videoIds: readonly string[], nowMs: number, signal?: AbortSignal): Promise<string[]>;
  selectFlagged(channelId: string, signal?: AbortSignal): Promise<{ rows: FlaggedMembersRow[]; truncated: boolean }>;
  clearMembers(channelId: string, rowIds: readonly string[], cutoffStamp: string, signal?: AbortSignal): Promise<string[]>;
  readDailyJob(signal?: AbortSignal): Promise<AvailabilityDailyJobState>;
  /** The trip-marker state row's JSON text, null without a row. */
  readTrips(signal?: AbortSignal): Promise<{ state: string | null }>;
  /** Sets one link's marker in whatever the row holds now, in one statement; the new state text. */
  markTrip(linkId: string, marker: MembersTripMarker, nowMs: number, signal?: AbortSignal): Promise<string>;
  /** Removes one link's marker while it is the one the run read (`observedAt` is its `at`); the new state text, or
   *  null when nothing was removed. */
  clearTrip(linkId: string, observedAt: number, signal?: AbortSignal): Promise<string | null>;
}

type Logger = Pick<typeof defaultLog, 'debug' | 'info' | 'warn' | 'error'>;

export interface YouTubeAvailabilityLaneDeps {
  store: YouTubeAvailabilityStore;
  /** runtime.poll.quota.snapshot, cached for 30 s. */
  quotaSnapshot: () => Promise<QuotaSnapshot>;
  /** Default: the youtubeAdapter singleton, charged through the installed background admission. */
  youtube?: Pick<YouTubeAdapter, 'fetchMembersPage'>;
  now?: () => number;
  /** Used only for the boot jitter. */
  random?: () => number;
  log?: Logger;
}

/**
 * The backfill's resume state: an entry for each link a run reached. `done` once its walk was judged (set,
 * tripped, capped or given up); `newFlags`, the sets it counted toward the channel's 200; and, for a link not done,
 * `pending`, the video ids of the set call last sent and not acknowledged, saved before the call. A link not done
 * is walked again from page 1 (a link is walked and judged whole within one invocation), and the ids of a call that
 * never came back stay reserved: on resume the ones still unflagged are judged fresh again without being counted
 * twice, and the rest count as set. Deleting or editing an entry drops that reservation. The CLI refuses any other
 * version.
 */
export interface MembersBackfillCursor {
  version: 2;
  links: Record<string, { done: boolean; newFlags: number; pending?: string[] }>;
}

export interface AvailabilityRunOptions {
  signal: AbortSignal;
  /** Unit budget for this run, 1..300 (defaults: event 8, daily 150, backfill-members 150); backfill-members needs
   *  at least 20, one whole walk. */
  maxUnits?: number;
  /** Reads and API calls still run; setMembers and clearMembers never run. */
  dryRun?: boolean;
  /** Limit the run to these channel slugs; an unknown slug ends it as invalid_input before any provider call. */
  channelSlugs?: readonly string[];
  /** backfill-members only: resume state, mutated in place, and a hook called before each set call and after each
   *  finished link (never in a dry run). */
  cursor?: MembersBackfillCursor;
  onProgress?: (cursor: MembersBackfillCursor) => Promise<void>;
}

export type AvailabilityEndReason =
  'quota_exceeded' | 'admission' | 'database' | 'unauthorized' | 'transport' | 'aborted' | 'invalid_input';

export interface AvailabilityRunResult {
  mode: AvailabilityMode; dryRun: boolean;
  /** 'disabled': YOUTUBE_AVAILABILITY is off (or unrecognised); nothing was read or called. */
  skipped: null | 'gate' | 'latched' | 'busy' | 'disabled';
  links: number; pages: number; units: number;
  matched: number; set: number; cleared: number;
  breakers: number; noMembers: number; backedOff: number; cachedSkipped: number; uumoNotInD1: number;
  walksComplete: number; walksUnjudged: number; clearsCapped: number;
  /** Links skipped before any fetch: their channel has more than one YouTube link, or an unknown count. */
  multiLinkSkipped: number;
  /** Page-1 looks that passed with rows to set but set nothing because the link carries a trip marker, plus set calls
   *  the stored marker refused (any mode). */
  tripLatched: number;
  stoppedAtMaxUnits: boolean;
  ended: null | { reason: AvailabilityEndReason; message: string };
  durationMs: number;
}

export interface YouTubeAvailabilityLane {
  armEventRuns(nowMs?: number): void;
  isEventRunDue(nowMs?: number): boolean;
  runEventIfDue(signal: AbortSignal): Promise<AvailabilityRunResult | null>;
  run(mode: AvailabilityMode, options: AvailabilityRunOptions): Promise<AvailabilityRunResult>;
  runDaily(options: { signal: AbortSignal }): Promise<AvailabilityRunResult>;
  takeChanged(): number;
  dailyJobState(signal?: AbortSignal): Promise<AvailabilityDailyJobState>;
}

/** The Pacific quota day as a day number since the epoch (the weekly walk slice key). */
export function pacificDayNumber(ms: number): number {
  return Math.round(Date.parse(youtubeQuotaDay(new Date(ms)) + 'T00:00:00Z') / DAY);
}

/** A link's weekly walk group, from its UUID: stable when links are added or removed. */
export function walkGroup(linkId: string): number {
  return parseInt(linkId.replace(/-/g, '').slice(0, 8), 16) % WALK_GROUPS;
}

/** The 27-character D1 timestamp form, or null for an unusable time. */
function d1Stamp(ms: number): string | null {
  return Number.isFinite(ms) ? new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z') : null;
}

type MembersPage = Awaited<ReturnType<YouTubeAdapter['fetchMembersPage']>>;
type ItemsPage = Extract<MembersPage, { noMembers: false }>;
type LinkRef = Pick<MembersLink, 'linkId' | 'channelId' | 'platformChannelId'>;
type CursorEntry = MembersBackfillCursor['links'][string];
type PageOutcome = 'ok' | 'tripped' | 'capped';
type TripReason = MembersTripReason;
/** One link's trip marker: when it tripped, until when its page-1 sets are held, and why. */
type TripMarker = MembersTripMarker;
const TRIP_REASONS: readonly string[] = ['total', 'no_published_at', 'ratio'];

/** A stamp as the set statement reads one: a number within ±(2^53 - 1). */
const isStamp = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= Number.MAX_SAFE_INTEGER;

/** The live markers of a saved state, or null when the text is not one. An entry that is not a marker (the set
 *  statement ignores it too, and the next mark drops it) is skipped. */
function parseTrips(text: string, nowMs: number): Map<string, TripMarker> | null {
  try {
    const value = JSON.parse(text) as { v?: unknown; links?: unknown };
    if (value?.v !== 1 || !value.links || typeof value.links !== 'object' || Array.isArray(value.links)) return null;
    const markers = new Map<string, TripMarker>();
    for (const [linkId, raw] of Object.entries(value.links as Record<string, unknown>)) {
      const m = raw as Partial<TripMarker> | null;
      if (!m || typeof m !== 'object' || Array.isArray(m) || !isStamp(m.at) || !isStamp(m.until)
        || typeof m.reason !== 'string' || !TRIP_REASONS.includes(m.reason)) continue;
      if (m.until > nowMs) markers.set(linkId, { at: m.at, until: m.until, reason: m.reason as TripReason });
    }
    return markers;
  } catch { return null; }
}
/** A judged page: 'ok' with its unflagged matches (counted toward the channel's new flags), or a trip or cap. */
interface Judged { outcome: PageOutcome; fresh: MembersPageMatch[] }
/** A walk of one link in one invocation: its verdict (null passed), staged sets, the ids seen and pages read. */
interface Walk { why: string | null; staged: MembersPageMatch[]; collected: Set<string>; pages: number }
/** 'backoff': the link failed and is backed off. 'bad_token': YouTube refused a page token; the link is not backed off. */
type FetchSkip = 'backoff' | 'bad_token';

/** The YOUTUBE_AVAILABILITY switch, read per run. Unset means on, so nothing waits on a person. */
function availabilitySwitch(raw = process.env.YOUTUBE_AVAILABILITY): { setting: 'on' | 'dry-run' | 'off'; known: boolean } {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'on') return { setting: 'on', known: true };
  if (value === 'dry-run') return { setting: 'dry-run', known: true };
  return { setting: 'off', known: value === 'off' };
}

/** 401/403 reasons that name the key or project rather than one playlist: every link would fail alike. */
const KEY_LEVEL_REASONS: ReadonlySet<string> = new Set(['accessNotConfigured', 'ipRefererBlocked', 'keyInvalid', 'keyExpired']);

/** True when an 'unauthorized' error is about the key or project (or its reason cannot be read), not one link. */
function keyLevelRefusal(error: PlatformError): boolean {
  const body = error.cause as { error?: { code?: unknown; errors?: unknown } } | null | undefined;
  const detail = body && typeof body === 'object' ? body.error : undefined;
  if (!detail || typeof detail !== 'object') return true;
  if (detail.code === 401) return true;
  const first = Array.isArray(detail.errors) ? (detail.errors[0] as { domain?: unknown; reason?: unknown } | undefined) : undefined;
  if (!first || typeof first !== 'object' || typeof first.reason !== 'string') return true;
  return first.domain === 'usageLimits' || KEY_LEVEL_REASONS.has(first.reason);
}

/** Ends the run: the reason and the error behind it. */
class RunEnd {
  constructor(readonly reason: AvailabilityEndReason, readonly error: unknown) {}
}
/** maxUnits reached before a fetch: stops the run without an error. */
class UnitsSpent {}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reject as soon as the signal aborts, even when the work ignores it (a hung provider or store). */
function untilAborted<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(work).then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/** A child signal that also aborts after `ms`; the timer is cleared when the work settles. */
function withDeadline<T>(parent: AbortSignal, ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error(`availability: run deadline of ${ms} ms passed`)), ms);
  timer.unref?.();
  return work(AbortSignal.any([parent, deadline.signal])).finally(() => clearTimeout(timer));
}

/** The adapter validates pages; this only refuses a shape the lane cannot read safely. */
function assertPage(page: unknown): asserts page is MembersPage {
  const value = page as { noMembers?: unknown; ids?: unknown; nextPageToken?: unknown } | null;
  if (value && value.noMembers === true) return;
  if (!value || value.noMembers !== false || !Array.isArray(value.ids) || value.ids.length > MEMBERS_PAGE_MAX_ITEMS
    || value.ids.some(id => typeof id !== 'string') || new Set(value.ids).size !== value.ids.length
    || !(value.nextPageToken === null || (typeof value.nextPageToken === 'string' && value.nextPageToken !== ''))) {
    throw new PlatformError('YouTube returned an invalid members page');
  }
}

function emptyResult(mode: AvailabilityMode, dryRun: boolean): AvailabilityRunResult {
  return {
    mode, dryRun, skipped: null, links: 0, pages: 0, units: 0, matched: 0, set: 0, cleared: 0,
    breakers: 0, noMembers: 0, backedOff: 0, cachedSkipped: 0, uumoNotInD1: 0,
    walksComplete: 0, walksUnjudged: 0, clearsCapped: 0, multiLinkSkipped: 0, tripLatched: 0, stoppedAtMaxUnits: false, ended: null,
    durationMs: 0,
  };
}

export function createYouTubeAvailabilityLane(deps: YouTubeAvailabilityLaneDeps): YouTubeAvailabilityLane {
  const { store, quotaSnapshot } = deps;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const log = deps.log ?? defaultLog;
  const youtube = () => deps.youtube ?? youtubeAdapter;

  // Process-local state (design §4): lost on restart, which only costs a re-check.
  let armed = false;
  let nextEventAt = Infinity;
  let inFlight = 0;
  let chain: Promise<unknown> = Promise.resolve();
  let changed = 0;
  let probed = false;
  let quotaLatchedDay: string | null = null;
  const checked = new Set<string>();
  const noMembersUntil = new Map<string, number>();
  const backoff = new Map<string, { failures: number; until: number }>();
  const breakerLoggedAt = new Map<string, number>();
  const multiLinkLoggedAt = new Map<string, number>();
  const holdLoggedAt = new Map<string, number>();
  /** Markers a mark statement failed to save: they hold the link's sets in this process until a run saves them. */
  const pendingMarks = new Map<string, TripMarker>();

  interface Run {
    mode: AvailabilityMode;
    signal: AbortSignal;
    maxUnits: number;
    dryRun: boolean;
    result: AvailabilityRunResult;
    touched: Set<string>;
    newFlags: Map<string, number>;
    capped: Set<string>;
    linksPerChannel: Map<string, number>;
    /** Per link this run: D1 rows matched on its pages, the oldest valid videoPublishedAt among those pages, the
     *  items listed, the first totalResults a page carried, and whether the last ratio check saw these totals. */
    totals: Map<string, Totals>;
    /** Links refused with a link-level 401/403 this run: a second one ends the run. */
    refused: Set<string>;
    /** The run's copy of the trip markers, read just before its first fetch (null: not read yet). It decides what to
     *  try; the set statement checks the stored marker itself. */
    trips: { markers: Map<string, TripMarker> } | null;
    /** Per link, its marker in the run's copy just before fetching its page 1: the only one the link's walk may clear.
     *  The copy can change later (another link's write returns the whole row), but a marker learned that way cannot be
     *  shown to predate the page, so this walk never clears it. */
    observed: Map<string, TripMarker | null>;
    /** Backfill: per channel, the video ids of a set call an earlier run sent and never saw acknowledged. They are
     *  in newFlags already, so judging them fresh again does not count them twice. */
    pending: Map<string, Set<string>>;
  }
  interface Totals { matched: number; oldestMs: number | null; items: number; total: number | null; ratioChecked: boolean }

  const isCached = (linkId: string) => (noMembersUntil.get(linkId) ?? 0) > now();
  const isBackedOff = (linkId: string) => (backoff.get(linkId)?.until ?? 0) > now();

  /** True (and counted, logged at most once an hour per link) when the link's channel has more than one YouTube
   *  link or an unknown count. The span counts every YouTube row of the channel and a row does not record its
   *  link, so one link's matches cannot be judged against it: such a link gets no fetch, set or clear. */
  function multiLink(run: Run, link: LinkRef): boolean {
    const links = run.linksPerChannel.get(link.channelId);
    if (links === 1) return false;
    run.result.multiLinkSkipped += 1;
    const at = now();
    if (at - (multiLinkLoggedAt.get(link.linkId) ?? -Infinity) >= BREAKER_LOG_INTERVAL_MS) {
      multiLinkLoggedAt.set(link.linkId, at);
      log.warn('availability: link skipped', { mode: run.mode, linkId: link.linkId, channelId: link.channelId,
        reason: 'multi_link', links: links ?? null });
    }
    return true;
  }

  function gateOpen(snapshot: QuotaSnapshot): boolean {
    const ratio = snapshot?.backgroundUnitsUsed / snapshot?.backgroundLimit;
    return snapshot?.mode === 'normal' && Number.isFinite(ratio) && ratio >= 0 && ratio < GATE_BACKGROUND_RATIO;
  }

  async function database<T>(run: Run, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    try {
      return await untilAborted(() => call(run.signal), run.signal);
    } catch (error) {
      throw new RunEnd(run.signal.aborted ? 'aborted' : 'database', error);
    }
  }

  /** One fetchMembersPage attempt: 1 unit whatever its outcome. 'backoff' means skip this link for now. */
  async function fetchPage(run: Run, link: LinkRef, pageToken: string | null): Promise<MembersPage | FetchSkip> {
    if (run.result.units >= run.maxUnits) {
      run.result.stoppedAtMaxUnits = true;
      throw new UnitsSpent();
    }
    run.result.units += 1;
    run.touched.add(link.linkId);
    const { signal } = run;
    // The Pacific day this request is admitted against, read before admission: a quota_exceeded answer that lands
    // after midnight belongs to it, and must not latch the fresh day.
    const requestDay = youtubeQuotaDay(new Date(now()));
    let dispatched = false;
    const onDispatch = () => { dispatched = true; };
    let page: MembersPage;
    try {
      page = await untilAborted(() => youtube().fetchMembersPage(link.platformChannelId,
        pageToken === null ? { signal, onDispatch } : { pageToken, signal, onDispatch }), signal);
      assertPage(page);
    } catch (error) {
      if (signal.aborted) throw new RunEnd('aborted', error);
      if (!(error instanceof PlatformError)) {
        // Before dispatch: admission (a D1 deadline, an unknown ledger outcome). After it: the network
        // (fetch failed, ECONNRESET), which is this request's problem, not the run's.
        if (!dispatched) throw new RunEnd('admission', error);
      } else if (error.code === 'quota_exceeded') {
        quotaLatchedDay = requestDay;
        throw new RunEnd('quota_exceeded', error);
      } else if (error.code === 'unauthorized') {
        // The key or project, or a second link refused this run: every link would fail alike.
        if (keyLevelRefusal(error) || [...run.refused].some(id => id !== link.linkId)) throw new RunEnd('unauthorized', error);
        run.refused.add(link.linkId);
      } else if (error.code === 'transport_unhealthy') {
        throw new RunEnd('transport', error);
      } else if (error.code === 'bad_request' && pageToken !== null) {
        // YouTube refused a token it handed out (or a stored one went stale): the walk is unjudged, the link is fine.
        log.warn('availability: page token refused', { mode: run.mode, linkId: link.linkId, error: error.message });
        return 'bad_token';
      }
      // rate_limited, bad_request, unknown, no code, a link-level 403, a network error: back this link off and go on.
      const failures = (backoff.get(link.linkId)?.failures ?? 0) + 1;
      const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
      backoff.set(link.linkId, { failures, until: now() + delay });
      run.result.backedOff += 1;
      log.warn('availability: link backed off', { mode: run.mode, linkId: link.linkId, failures, delayMs: delay,
        code: error instanceof PlatformError ? error.code ?? null : null, error: message(error) });
      return 'backoff';
    }
    backoff.delete(link.linkId);
    if (!page.noMembers) {
      run.result.pages += 1;
      if (!probed && page.ids.length > 0) {
        probed = true;
        // P1 probe (contract-pr1): what the API key's UUMO answer looks like in production. The token checks
        // compare a real nextPageToken with the adapter's request rule (1..256 characters of [A-Za-z0-9_-]).
        log.info('availability: members probe', { mode: run.mode, linkId: link.linkId, items: page.ids.length,
          hasTotalResults: page.totalResults !== null, totalResults: page.totalResults,
          allPublishedAt: page.allPublishedAt, hasNextPageToken: page.nextPageToken !== null,
          nextPageTokenLength: page.nextPageToken?.length ?? null,
          nextPageTokenSendable: page.nextPageToken === null ? null : isYouTubeMembersPageToken(page.nextPageToken) });
      }
    }
    return page;
  }

  /** Page 1 said there is no members playlist: cache the link for 24 h; write and clear nothing. */
  function noMembers(run: Run, link: LinkRef, page: Extract<MembersPage, { noMembers: true }>): void {
    run.result.noMembers += 1;
    const wasCached = isCached(link.linkId);
    noMembersUntil.set(link.linkId, now() + NO_MEMBERS_TTL_MS);
    if (!wasCached) log.info('availability: no members playlist', { mode: run.mode, linkId: link.linkId, channelId: link.channelId, reason: page.reason });
  }

  /**
   * Counts a breaker trip and logs it at most once an hour per link. Only a walk's verdict that a page-1 run cannot
   * reach again marks the link (see markTrip): a ratio or no_published_at trip on page 2 or later, or on the walk's
   * final totals (`walkLevel`). A page-1 trip is judged again by every page-1 run, and a 'total' trip says that one
   * answer contradicted itself, not that the feed is uploads-like: both stay this run's verdict.
   */
  async function trip(run: Run, link: LinkRef, reason: TripReason, fields: Record<string, unknown>, walkLevel: boolean): Promise<'tripped'> {
    run.result.breakers += 1;
    const at = now();
    if (at - (breakerLoggedAt.get(link.linkId) ?? -Infinity) >= BREAKER_LOG_INTERVAL_MS) {
      breakerLoggedAt.set(link.linkId, at);
      log.warn('availability: members breaker', { mode: run.mode, linkId: link.linkId, channelId: link.channelId, ...fields, reason });
    }
    if (walkLevel && reason !== 'total') await markTrip(run, link, reason);
    return 'tripped';
  }

  /** The run's trip markers, read on first use: one D1 read per run, then a save of each marker an earlier run of
   *  this process could not save (a failure ends the run before its first fetch). It is saved as a fresh mark, never
   *  with the held stamp: the held mark may have committed with its acknowledgement lost and another process may
   *  have saved a newer marker since, and a stamp no walk has read cannot bring an older marker back for that walk to
   *  clear (its 14 days also outlast the newer one's). A state that cannot be read starts empty and is replaced by
   *  the next mark (a stuck lane would need a person). */
  async function loadTrips(run: Run): Promise<NonNullable<Run['trips']>> {
    if (run.trips) return run.trips;
    const trips = await refreshTrips(run);
    if (run.dryRun) return trips;
    for (const [linkId, held] of [...pendingMarks]) {
      const at = now();
      const fresh: TripMarker = { at, until: at + TRIP_MARKER_TTL_MS, reason: held.reason };
      const state = await database(run, signal => store.markTrip(linkId, fresh, at, signal));
      pendingMarks.delete(linkId);
      trips.markers = markersOf(run, state);
      overlayPending(trips);
      log.info('availability: trip marker set', { mode: run.mode, linkId, reason: fresh.reason, until: fresh.until,
        markers: trips.markers.size, retried: true });
    }
    return trips;
  }

  /** Page 1 of a link, after the run's one read of the markers, recording the link's marker as the run sees it then
   *  (see Run.observed). Every page-1 fetch goes through here. */
  async function firstPage(run: Run, link: LinkRef) {
    await loadTrips(run);
    run.observed.set(link.linkId, marker(run, link));
    return fetchPage(run, link, null);
  }

  /** Reads the markers again (after a refused set, or a clear that removed nothing). */
  async function refreshTrips(run: Run): Promise<NonNullable<Run['trips']>> {
    const row = await database(run, signal => store.readTrips(signal));
    run.trips = { markers: markersOf(run, row.state) };
    overlayPending(run.trips);
    return run.trips;
  }

  /** This process's unsaved markers hold like stored ones (the expired ones are dropped). */
  function overlayPending(trips: NonNullable<Run['trips']>): void {
    for (const [linkId, held] of [...pendingMarks]) {
      if (held.until <= now()) pendingMarks.delete(linkId);
      else trips.markers.set(linkId, held);
    }
  }

  /** The live markers of a stored state; one that is not a saved state is logged and read as empty. */
  function markersOf(run: Run, text: string | null): Map<string, TripMarker> {
    const markers = text === null ? new Map<string, TripMarker>() : parseTrips(text, now());
    if (markers) return markers;
    log.warn('availability: trip markers unreadable; starting empty', { mode: run.mode, chars: text?.length ?? 0 });
    return new Map();
  }

  /** The link's live marker, if the run's markers are read and hold one. */
  function marker(run: Run, link: LinkRef): TripMarker | null {
    const m = run.trips?.markers.get(link.linkId);
    return m && m.until > now() ? m : null;
  }

  /** Marks the link for TRIP_MARKER_TTL_MS with a fresh stamp, every walk-level trip: the run's copy may show a
   *  marker another process has cleared since, so it never decides to skip. One statement that sets this link's entry
   *  in whatever the row holds. A failure ends the run, and the marker is kept in this process (see loadTrips). A dry
   *  run changes the run's copy only. */
  async function markTrip(run: Run, link: LinkRef, reason: TripReason): Promise<void> {
    const at = now();
    const trips = await loadTrips(run);
    const next: TripMarker = { at, until: at + TRIP_MARKER_TTL_MS, reason };
    trips.markers.set(link.linkId, next);
    if (run.dryRun) return;
    let state: string;
    try {
      state = await database(run, signal => store.markTrip(link.linkId, next, at, signal));
    } catch (error) {
      pendingMarks.set(link.linkId, next);
      log.warn('availability: trip marker not saved; held in this process', { mode: run.mode, linkId: link.linkId,
        channelId: link.channelId, reason, until: next.until, error: message(error instanceof RunEnd ? error.error : error) });
      throw error;
    }
    pendingMarks.delete(link.linkId);
    trips.markers = markersOf(run, state);
    overlayPending(trips);
    trips.markers.set(link.linkId, next);
    log.info('availability: trip marker set', { mode: run.mode, linkId: link.linkId, channelId: link.channelId,
      reason, until: next.until, markers: trips.markers.size });
  }

  /** Before a complete walk's sets: removes the link's marker, if it had one when the run fetched the link's page 1
   *  and the walk matched D1 rows and passed a ratio check on its final totals (an empty walk, or one whose matches
   *  were all flagged already, is no evidence). Only that marker is removed (the same stamp, so no two hosts' clocks
   *  are compared): one the copy did not hold then stays, even when the copy has learned it since through another
   *  link's write, and the set statement then refuses the walk's sets. */
  async function clearTrip(run: Run, link: LinkRef): Promise<void> {
    const totals = run.totals.get(link.linkId);
    const seen = run.observed.get(link.linkId) ?? null;
    if (!seen || seen.until <= now() || !totals || totals.matched === 0 || !totals.ratioChecked) return;
    const trips = run.trips!;
    if (run.dryRun) {
      if (trips.markers.get(link.linkId) === seen) trips.markers.delete(link.linkId);
      return;
    }
    if (pendingMarks.get(link.linkId) === seen) {
      // Never saved: the complete walk releases it here, and nothing is stored to clear.
      pendingMarks.delete(link.linkId);
      trips.markers.delete(link.linkId);
      return;
    }
    const state = await database(run, signal => store.clearTrip(link.linkId, seen.at, signal));
    if (state === null) {
      await refreshTrips(run);
      return;
    }
    trips.markers = markersOf(run, state);
    overlayPending(trips);
    log.info('availability: trip marker cleared', { mode: run.mode, linkId: link.linkId, channelId: link.channelId,
      markers: trips.markers.size });
  }

  /** True for a walk that listed exactly page 1's totalResults: the only walk that can release a marked link. */
  function complete(first: ItemsPage, walk: Walk): boolean {
    return first.totalResults !== null && walk.collected.size === first.totalResults;
  }

  /** True (counted, and logged at most once an hour per link) when a page-1 run must hold the link's sets. */
  function held(run: Run, link: LinkRef): boolean {
    const m = marker(run, link);
    if (!m) return false;
    run.result.tripLatched += 1;
    const at = now();
    if (at - (holdLoggedAt.get(link.linkId) ?? -Infinity) >= BREAKER_LOG_INTERVAL_MS) {
      holdLoggedAt.set(link.linkId, at);
      log.info('availability: trip marker holds sets', { mode: run.mode, linkId: link.linkId, channelId: link.channelId,
        reason: m.reason, at: m.at, until: m.until });
    }
    return true;
  }

  /**
   * Matches the page against D1 and runs the breaker on the link's running totals. It writes nothing: an 'ok'
   * page's unflagged matches are returned, and from here on they count toward the channel's new flags this run.
   * `walkLevel` is true for a walk's page 2 or later (its trips can mark the link; see trip).
   */
  async function judge(run: Run, link: LinkRef, page: ItemsPage, walkLevel = false): Promise<Judged> {
    const { channelId } = link;
    // Walks stop at a duplicate id, so no row or item is counted twice for a link. Every page counts, an empty one
    // included: the first totalResults a page carries (page 1's, when it has one) bounds the walk.
    const totals = run.totals.get(link.linkId) ?? { matched: 0, oldestMs: null, items: 0, total: null, ratioChecked: true };
    run.totals.set(link.linkId, totals);
    totals.items += page.ids.length;
    if (totals.total === null) totals.total = page.totalResults;
    // More items than the page's own totalResults, or than page 1's over the walk: the answer contradicts itself.
    if ((page.totalResults !== null && page.ids.length > page.totalResults) || (totals.total !== null && totals.items > totals.total)) {
      return { outcome: await trip(run, link, 'total', { items: page.ids.length, walkItems: totals.items,
        totalResults: page.totalResults !== null && page.ids.length > page.totalResults ? page.totalResults : totals.total }, walkLevel), fresh: [] };
    }
    if (page.ids.length === 0) return { outcome: 'ok', fresh: [] };
    if (run.capped.has(channelId)) return { outcome: 'capped', fresh: [] };
    const matches = await database(run, signal => store.matchPage(channelId, page.ids, signal));
    run.result.matched += matches.length;
    run.result.uumoNotInD1 += Math.max(0, page.ids.length - matches.length);
    totals.matched += matches.length;
    const pageOldestMs = page.oldestPublishedAt === null ? NaN : Date.parse(page.oldestPublishedAt);
    const older = Number.isFinite(pageOldestMs) && (totals.oldestMs === null || pageOldestMs < totals.oldestMs);
    if (older) totals.oldestMs = pageOldestMs;
    // Totals the last ratio check did not see: a walk checks them once more before it commits.
    if (matches.length > 0 || older) totals.ratioChecked = false;
    const fresh = matches.filter(match => !match.isMembersOnly);
    let reason: 'no_published_at' | 'ratio' | null = null;
    let span: number | null = null;
    if (matches.length >= BREAKER_MIN_MATCHES && page.oldestPublishedAt === null) {
      reason = 'no_published_at';
    } else if (fresh.length > 0) {
      ({ reason, span } = await ratio(run, link, totals));
    }
    if (reason) return { outcome: await trip(run, link, reason, { matched: totals.matched, pageMatched: matches.length, span, items: page.ids.length }, walkLevel), fresh: [] };
    if (fresh.length === 0) return { outcome: 'ok', fresh };
    const prior = run.newFlags.get(channelId) ?? 0;
    const added = counted(run, channelId, fresh);
    if (prior + added > MAX_NEW_FLAGS_PER_CHANNEL_PER_RUN) {
      run.capped.add(channelId);
      log.warn('availability: members cap', { mode: run.mode, linkId: link.linkId, channelId,
        newFlags: prior, wouldAdd: added, cap: MAX_NEW_FLAGS_PER_CHANNEL_PER_RUN });
      return { outcome: 'capped', fresh: [] };
    }
    run.newFlags.set(channelId, prior + added);
    return { outcome: 'ok', fresh };
  }

  /** The ratio check on the link's totals so far: M <= 0.6·spanCount(oldest). No usable publish time, or a span the
   *  breaker cannot compare, fails it (fail safe). */
  async function ratio(run: Run, link: LinkRef, totals: Totals): Promise<{ reason: 'no_published_at' | 'ratio' | null; span: number | null }> {
    const since = totals.oldestMs === null ? null : d1Stamp(totals.oldestMs);
    if (since === null) return { reason: 'no_published_at', span: null };
    const span = await database(run, signal => store.spanCount(link.channelId, since, signal));
    if (!(totals.matched <= BREAKER_RATIO * span)) return { reason: 'ratio', span };
    totals.ratioChecked = true;
    return { reason: null, span };
  }

  /** How many of these matches count toward the channel's 200: ids of an unacknowledged earlier set already do. */
  function counted(run: Run, channelId: string, matches: readonly MembersPageMatch[]): number {
    const pending = run.pending.get(channelId);
    return pending ? matches.filter(match => !pending.has(match.platformVideoId)).length : matches.length;
  }

  /** Staged sets that will not be written stop counting toward the channel's new flags. */
  function release(run: Run, link: LinkRef, staged: readonly MembersPageMatch[]): void {
    const count = counted(run, link.channelId, staged);
    if (count > 0) run.newFlags.set(link.channelId, (run.newFlags.get(link.channelId) ?? 0) - count);
  }

  /**
   * Writes judged sets, at most 50 video ids a call (the store's limit), and logs one line per row set. A backfill
   * passes its cursor entry: each call's video ids are saved as entry.pending before the call is sent (a failed save
   * sends nothing), and only a definite acknowledgement moves them into entry.newFlags (as the rows the call
   * changed), so a lost acknowledgement or a failed set stays reserved. An earlier run's pending ids that this walk
   * stages again are still unflagged (that call did not commit) and are sent again; the rest count as set.
   */
  async function commit(run: Run, link: LinkRef, staged: readonly MembersPageMatch[],
    entry?: CursorEntry, save?: () => Promise<void>): Promise<void> {
    const { channelId } = link;
    const unique = [...new Map(staged.map(match => [match.platformVideoId, match])).values()];
    if (entry?.pending && !run.dryRun) {
      const again = new Set(unique.map(match => match.platformVideoId));
      entry.newFlags += entry.pending.filter(id => !again.has(id)).length;
      delete entry.pending;
    }
    for (let i = 0; i < unique.length; i += MEMBERS_PAGE_MAX_ITEMS) {
      const chunk = unique.slice(i, i + MEMBERS_PAGE_MAX_ITEMS);
      let setIds: string[];
      let short = false;
      if (run.dryRun) setIds = chunk.map(match => match.rowId);
      else {
        if (entry) {
          entry.pending = chunk.map(match => match.platformVideoId);
          await save?.();
        }
        const ids = chunk.map(match => match.platformVideoId);
        setIds = await database(run, signal => store.setMembers(channelId, link.linkId, ids, now(), signal));
        if (entry) {
          entry.newFlags += setIds.length;
          delete entry.pending;
        }
        changed += setIds.length;
        short = setIds.length < chunk.length;
      }
      run.result.set += setIds.length;
      // One line per row, like a clear: a false flag can be found and reverted from the logs.
      const videoOf = new Map(chunk.map(match => [match.rowId, match.platformVideoId]));
      for (const rowId of setIds) {
        log.info('availability: members set', { mode: run.mode, linkId: link.linkId, channelId, rowId,
          platformVideoId: videoOf.get(rowId) ?? null, ...(run.dryRun ? { dryRun: true } : {}) });
      }
      // Fewer rows than sent: another process flagged some (idempotent), or the link's stored marker refused the
      // call. Read the markers again (after the rows written are logged and counted); a live one means no later call
      // of this commit would write either.
      if (short && await refusedByMarker(run, link)) return;
    }
  }

  /** After a set that changed fewer rows than it sent: true (counted as tripLatched, and logged) when the link now
   *  has a live stored marker, which refuses every set of the link. */
  async function refusedByMarker(run: Run, link: LinkRef): Promise<boolean> {
    await refreshTrips(run);
    const m = marker(run, link);
    if (!m) return false;
    run.result.tripLatched += 1;
    log.info('availability: trip marker refused sets', { mode: run.mode, linkId: link.linkId, channelId: link.channelId,
      reason: m.reason, at: m.at, until: m.until });
    return true;
  }

  /** A finished backfill link without a commit: an unacknowledged earlier set counts as set (it cannot be told
   *  apart here, and the link is not walked again). */
  function settle(entry: CursorEntry): void {
    if (!entry.pending) return;
    entry.newFlags += entry.pending.length;
    delete entry.pending;
  }

  async function eventRun(run: Run, only: Set<string> | null): Promise<void> {
    const candidates = await database(run, signal => store.selectEventCandidates(now(), signal));
    // Per link: a channel's sibling links share a row, and one link's look says nothing about the other's playlist.
    const key = (c: MembersEventCandidate) => `${c.rowId}:${c.linkId}:${c.phase}`;
    const current = new Set(candidates.map(key));
    for (const k of checked) if (!current.has(k)) checked.delete(k);
    if (run.linksPerChannel.size === 0) {
      // No link list was read: each candidate row comes once per YouTube link of its channel, a row's links
      // together, so a channel's distinct links over its rows are its YouTube links. At the row limit the last
      // row's links may be cut: it does not count, and a channel seen only there stays unknown (skipped).
      const tail = candidates.length >= MEMBERS_EVENT_CANDIDATE_LIMIT ? candidates[candidates.length - 1]!.rowId : null;
      const linksOf = new Map<string, Set<string>>();
      for (const c of candidates) {
        if (c.rowId === tail) continue;
        const set = linksOf.get(c.channelId) ?? new Set<string>();
        set.add(c.linkId);
        linksOf.set(c.channelId, set);
      }
      for (const [channelId, set] of linksOf) run.linksPerChannel.set(channelId, set.size);
    }
    // Due pairs grouped by link, in candidate order (live, scheduled, ended).
    const groups = new Map<string, { link: LinkRef; keys: string[] }>();
    for (const candidate of candidates) {
      if (only && !only.has(candidate.linkId)) continue;
      const k = key(candidate);
      if (checked.has(k)) continue;
      const group = groups.get(candidate.linkId)
        ?? { link: { linkId: candidate.linkId, channelId: candidate.channelId, platformChannelId: candidate.platformChannelId }, keys: [] };
      group.keys.push(k);
      groups.set(candidate.linkId, group);
    }
    let taken = 0;
    for (const { link, keys } of groups.values()) {
      if (isCached(link.linkId)) { run.result.cachedSkipped += 1; continue; }
      if (isBackedOff(link.linkId)) { run.result.backedOff += 1; continue; }
      // Before the cap: a skipped group takes no slot, and its pairs stay unchecked (the skip costs nothing).
      if (multiLink(run, link)) continue;
      if (taken >= EVENT_MAX_LINKS) break;
      taken += 1;
      // One read of the trip markers, just before the run's first fetch (a failed read ends the run having spent
      // nothing; a run that fetches nothing reads nothing).
      const page = await firstPage(run, link);
      if (typeof page === 'string') continue; // backed off (page 1 has no token to refuse)
      if (page.noMembers) noMembers(run, link, page);
      else {
        // Event runs judge and set page 1 alone.
        const judged = await judge(run, link, page);
        if (judged.outcome === 'ok') await pageOne(run, link, judged.fresh);
      }
      // Success, no members, a breaker or cap trip: this pair has had its look.
      for (const k of keys) checked.add(k);
    }
  }

  /** A page-1 run's sets: written, unless the link carries a trip marker (then held, and nothing is written). A look
   *  with nothing to set holds nothing, so it is not counted or logged. */
  async function pageOne(run: Run, link: LinkRef, fresh: readonly MembersPageMatch[]): Promise<void> {
    if (fresh.length === 0) return;
    if (held(run, link)) release(run, link, fresh);
    else await commit(run, link, fresh);
  }

  async function dailyRun(run: Run, links: MembersLink[]): Promise<void> {
    const group = pacificDayNumber(now()) % WALK_GROUPS;
    const firstPages = new Map<string, Judged & { page: ItemsPage }>();
    // (a) page 1 of every uncached link. Outside today's slice it is judged and set alone (held while the link
    // carries a trip marker); in the slice its sets are staged for the walk, which judges the link whole.
    for (const link of links) {
      if (isCached(link.linkId)) { run.result.cachedSkipped += 1; continue; }
      if (isBackedOff(link.linkId)) { run.result.backedOff += 1; continue; }
      if (multiLink(run, link)) continue;
      // One read of the trip markers, just before the run's first fetch (see eventRun).
      const page = await firstPage(run, link);
      if (typeof page === 'string') continue; // backed off (page 1 has no token to refuse)
      if (page.noMembers) { noMembers(run, link, page); continue; }
      const judged = await judge(run, link, page);
      if (walkGroup(link.linkId) !== group) {
        if (judged.outcome === 'ok') await pageOne(run, link, judged.fresh);
        continue;
      }
      if (judged.outcome === 'ok') firstPages.set(link.linkId, { ...judged, page });
      else unjudged(run, link, judged.outcome, 1, page.ids.length);
    }
    // (b) a complete walk of today's slice, reusing page 1: its sets, then the guarded clears.
    for (const link of links) {
      const first = firstPages.get(link.linkId);
      if (first) await walkAndClear(run, link, first.page, first.fresh);
    }
  }

  function unjudged(run: Run, link: LinkRef, why: string, pages: number, items: number): void {
    run.result.walksUnjudged += 1;
    log.info('availability: walk unjudged', { mode: run.mode, linkId: link.linkId, channelId: link.channelId, why, pages, items });
  }

  /**
   * Follows one link's nextPageToken on from page 1 (fetched and judged 'ok' by the caller) within this invocation,
   * staging each page's unflagged matches; it writes nothing. `why` is null only for a walk that reached its last
   * page within 20 pages with no trip, cap, anomaly, token problem or error, and whose final totals pass the ratio
   * (checked once more when the last check did not see them: later pages of rows flagged already add to M without
   * a check). A run end, or the unit budget, mid-walk is logged unjudged and rethrown.
   */
  async function walkOn(run: Run, link: LinkRef, first: ItemsPage, fresh: readonly MembersPageMatch[]): Promise<Walk> {
    const walk: Walk = { why: null, staged: [...fresh], collected: new Set(first.ids), pages: 1 };
    const tokens = new Set<string>();
    let token = first.nextPageToken;
    try {
      while (token !== null) {
        if (walk.pages >= WALK_MAX_PAGES) { walk.why = 'page_cap'; break; }
        if (tokens.has(token)) { walk.why = 'repeated_token'; break; }
        // A token the adapter would refuse is not worth a unit, and says nothing about the playlist.
        if (!isYouTubeMembersPageToken(token)) { walk.why = 'unsendable_token'; break; }
        tokens.add(token);
        const page = await fetchPage(run, link, token);
        if (page === 'bad_token') { walk.why = 'bad_token'; break; }
        if (page === 'backoff') { walk.why = 'error'; break; }
        walk.pages += 1;
        if (page.noMembers) { walk.why = 'no_members_mid_walk'; break; }
        if (page.ids.some(id => walk.collected.has(id))) { walk.why = 'duplicate_id'; break; }
        const judged = await judge(run, link, page, true);
        if (judged.outcome !== 'ok') { walk.why = judged.outcome; break; }
        walk.staged.push(...judged.fresh);
        for (const id of page.ids) walk.collected.add(id);
        token = page.nextPageToken;
      }
      const totals = run.totals.get(link.linkId);
      if (walk.why === null && walk.staged.length > 0 && totals && !totals.ratioChecked) {
        const { reason, span } = await ratio(run, link, totals);
        if (reason) {
          walk.why = await trip(run, link, reason, { matched: totals.matched, span, items: walk.collected.size, pages: walk.pages, final: true }, true);
        }
      }
    } catch (error) {
      unjudged(run, link, error instanceof UnitsSpent ? 'max_units' : 'run_ended', walk.pages, walk.collected.size);
      throw error;
    }
    return walk;
  }

  async function walkAndClear(run: Run, link: LinkRef, first: ItemsPage, fresh: readonly MembersPageMatch[]): Promise<void> {
    // Start only when the units left cover the rest of a walk: one cut short would write nothing anyway.
    if (first.nextPageToken !== null && run.maxUnits - run.result.units < WALK_MAX_PAGES - 1) {
      run.result.stoppedAtMaxUnits = true;
      release(run, link, fresh);
      return unjudged(run, link, 'max_units', 1, first.ids.length);
    }
    const walk = await walkOn(run, link, first, fresh);
    // A marked link is released only by a complete walk: a short answer cannot show that the feed the marker judged
    // whole is members-like now.
    if (walk.why === null && marker(run, link) && !complete(first, walk)) walk.why = 'marked_incomplete';
    // Every page's sets, page 1's included, are written only when the whole walk passed, after the marker (if any)
    // is cleared: the set statement refuses a link whose stored marker is live.
    if (walk.why === null) {
      await clearTrip(run, link);
      await commit(run, link, walk.staged);
    } else release(run, link, walk.staged);
    const { collected, pages } = walk;
    let why = walk.why;
    if (!why && collected.size === 0) why = 'empty';
    // P1 never confirmed totalResults for an API key. Without it a short last page with no token would read as
    // complete and clear rows that are only on later pages, so the walk stays unjudged (a missed clear only
    // delays an untag). Relax this once a probe line shows the field is absent but walks are complete.
    if (!why && first.totalResults === null) why = 'no_total';
    // Fewer items than totalResults (a privated or removed video still counted) contradicts nothing (more items
    // trip the breaker as 'total'), so for an unmarked link it stops only the clears: a row on the missing item could
    // read as absent. (A marked link's walk had to be complete already: see marked_incomplete above.)
    if (!why && collected.size !== first.totalResults) why = 'total_mismatch';
    // Rows belong to the channel, not the link: a second YouTube link's members would read as absent. (Such a
    // channel is skipped before any fetch; this stays as a second guard on the clears.)
    if (!why && run.linksPerChannel.get(link.channelId) !== 1) why = 'shared_channel';
    if (why) return unjudged(run, link, why, pages, collected.size);
    const flagged = await database(run, signal => store.selectFlagged(link.channelId, signal));
    if (flagged.truncated) return unjudged(run, link, 'flagged_truncated', pages, collected.size);
    run.result.walksComplete += 1;
    const cutoff = d1Stamp(now() - CLEAR_MIN_AGE_MS)!;
    const absent = [...flagged.rows]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.rowId.localeCompare(b.rowId))
      .filter(row => !collected.has(row.platformVideoId) && row.createdAt < cutoff);
    const batch = absent.slice(0, MAX_CLEARS_PER_CHANNEL_PER_RUN);
    if (absent.length > batch.length) {
      run.result.clearsCapped += absent.length - batch.length;
      log.warn('availability: members clears capped', { mode: run.mode, linkId: link.linkId, channelId: link.channelId,
        absent: absent.length, clearing: batch.length });
    }
    if (batch.length === 0) return;
    const cleared = run.dryRun ? batch.map(row => row.rowId)
      : await database(run, signal => store.clearMembers(link.channelId, batch.map(row => row.rowId), cutoff, signal));
    run.result.cleared += cleared.length;
    if (!run.dryRun) changed += cleared.length;
    const byId = new Map(batch.map(row => [row.rowId, row]));
    for (const rowId of cleared) {
      log.info('availability: members cleared', { mode: run.mode, linkId: link.linkId, channelId: link.channelId, rowId,
        platformVideoId: byId.get(rowId)?.platformVideoId ?? null, ...(run.dryRun ? { dryRun: true } : {}) });
    }
  }

  async function backfillRun(run: Run, links: MembersLink[], cursor: MembersBackfillCursor,
    onProgress: AvailabilityRunOptions['onProgress']): Promise<void> {
    const progress = async () => {
      if (run.dryRun || !onProgress) return;
      await database(run, () => onProgress(cursor));
    };
    // The 200-flag cap is a per-channel total (design §2): count what earlier runs of this cursor flagged, and the
    // ids of a set they sent and never saw acknowledged. Those ids are reserved: judged fresh again (that set did
    // not commit), they are not counted a second time.
    const channelOf = new Map(links.map(link => [link.linkId, link.channelId]));
    for (const [linkId, entry] of Object.entries(cursor.links)) {
      const channelId = channelOf.get(linkId);
      if (channelId === undefined) continue;
      run.newFlags.set(channelId, (run.newFlags.get(channelId) ?? 0) + entry.newFlags + (entry.pending?.length ?? 0));
      if (entry.pending?.length) {
        const ids = run.pending.get(channelId) ?? new Set<string>();
        for (const id of entry.pending) ids.add(id);
        run.pending.set(channelId, ids);
      }
    }
    // A channel at 200 with nothing pending can set nothing more; with pending ids its walk may still send them.
    for (const [channelId, flags] of run.newFlags) {
      if (flags >= MAX_NEW_FLAGS_PER_CHANNEL_PER_RUN && !run.pending.has(channelId)) run.capped.add(channelId);
    }
    for (const link of links) {
      const existing = cursor.links[link.linkId];
      if (existing?.done) continue;
      // No cursor entry and no progress write: a later backfill covers the link once its channel has one link.
      if (multiLink(run, link)) continue;
      const entry = () => existing ?? (cursor.links[link.linkId] = { done: false, newFlags: 0 });
      // A capped channel stays capped: its links are done, so a resumed run does not pay for them again.
      if (run.capped.has(link.channelId)) {
        const capped = entry();
        capped.done = true;
        settle(capped);
        unjudged(run, link, 'capped', 0, 0);
        await progress();
        continue;
      }
      // The breaker's totals live in one invocation, so a link is walked and judged whole in one invocation or
      // not at all: it starts only when the units left cover its longest walk, and an unfinished link always
      // starts again at page 1.
      if (run.maxUnits - run.result.units < WALK_MAX_PAGES) {
        run.result.stoppedAtMaxUnits = true;
        throw new UnitsSpent();
      }
      const state = entry();
      // One read of the trip markers, just before the run's first fetch (see eventRun).
      const first = await firstPage(run, link);
      if (typeof first === 'string') continue; // backed off: not done, so the next run starts it at page 1 again
      if (first.noMembers) { noMembers(run, link, first); state.done = true; settle(state); await progress(); continue; }
      const judged = await judge(run, link, first);
      const walk: Walk = judged.outcome === 'ok' ? await walkOn(run, link, first, judged.fresh)
        : { why: judged.outcome, staged: [], collected: new Set(first.ids), pages: 1 };
      // A marked link is released only by a complete walk (see walkAndClear).
      if (walk.why === null && marker(run, link) && !complete(first, walk)) walk.why = 'marked_incomplete';
      if (walk.why !== null) release(run, link, walk.staged);
      // A transient error mid-walk: nothing written and the link not done, so the next run walks it from page 1.
      if (walk.why === 'error') continue;
      // Tripped, capped, an anomaly or a token problem: nothing written, and done, so a resumed run does not pay
      // for it again (uploads-like data would only trip again; the weekly daily walk still covers the link).
      if (walk.why !== null) {
        state.done = true;
        settle(state);
        unjudged(run, link, walk.why, walk.pages, walk.collected.size);
        await progress();
        continue;
      }
      // A passing walk: the link's trip marker, if any, is cleared first (the set statement refuses a marked link).
      await clearTrip(run, link);
      await commit(run, link, walk.staged, state, progress);
      state.done = true;
      await progress();
    }
  }

  async function execute(mode: AvailabilityMode, options: AvailabilityRunOptions): Promise<AvailabilityRunResult> {
    const started = now();
    const toggle = availabilitySwitch();
    const result = emptyResult(mode, options.dryRun === true || toggle.setting === 'dry-run');
    const run: Run = {
      mode, signal: options.signal, maxUnits: options.maxUnits ?? DEFAULT_MAX_UNITS[mode], dryRun: result.dryRun, result,
      touched: new Set(), newFlags: new Map(), capped: new Set(), linksPerChannel: new Map(), totals: new Map(), refused: new Set(),
      trips: null, observed: new Map(), pending: new Map(),
    };
    try {
      if (!Object.hasOwn(DEFAULT_MAX_UNITS, mode)) throw new RunEnd('invalid_input', new Error(`Unknown availability mode ${String(mode)}`));
      if (!Number.isInteger(run.maxUnits) || run.maxUnits < 1 || run.maxUnits > MAX_UNITS_LIMIT) {
        throw new RunEnd('invalid_input', new Error(`maxUnits must be an integer in 1..${MAX_UNITS_LIMIT}`));
      }
      if (mode === 'backfill-members' && run.maxUnits < WALK_MAX_PAGES) {
        throw new RunEnd('invalid_input', new Error(`backfill-members needs maxUnits of at least ${WALK_MAX_PAGES}, one whole walk`));
      }
      if (run.signal.aborted) throw new RunEnd('aborted', run.signal.reason);
      if (toggle.setting === 'off') {
        result.skipped = 'disabled';
        if (!toggle.known) {
          log.warn('availability: unknown YOUTUBE_AVAILABILITY value; the lane stays off', { mode,
            value: String(process.env.YOUTUBE_AVAILABILITY ?? '').slice(0, 32), accepted: ['on', 'dry-run', 'off'] });
        }
      } else if (quotaLatchedDay === youtubeQuotaDay(new Date(now()))) {
        result.skipped = 'latched';
      } else {
        const snapshot = await database(run, () => quotaSnapshot());
        if (!gateOpen(snapshot)) result.skipped = 'gate';
      }
      if (result.skipped === null) {
        const slugs = options.channelSlugs ?? [];
        let links: MembersLink[] = [];
        if (mode !== 'event' || slugs.length > 0) {
          links = await database(run, signal => store.selectLinks(signal));
          for (const link of links) run.linksPerChannel.set(link.channelId, (run.linksPerChannel.get(link.channelId) ?? 0) + 1);
        }
        let only: Set<string> | null = null;
        if (slugs.length > 0) {
          const unknown = slugs.filter(slug => !links.some(link => link.channelSlug === slug));
          if (unknown.length) throw new RunEnd('invalid_input', new Error(`Unknown channel slug(s): ${unknown.join(', ')}`));
          links = links.filter(link => slugs.includes(link.channelSlug));
          only = new Set(links.map(link => link.linkId));
        }
        if (mode === 'event') await eventRun(run, only);
        else if (mode === 'daily') await dailyRun(run, links);
        else await backfillRun(run, links, options.cursor ?? { version: 2, links: {} }, options.onProgress);
      }
    } catch (error) {
      if (!(error instanceof UnitsSpent)) {
        const end = error instanceof RunEnd ? error : new RunEnd(run.signal.aborted ? 'aborted' : 'database', error);
        result.ended = { reason: end.reason, message: message(end.error) };
        log.error('availability: run ended', end.error, { mode, reason: end.reason });
      }
    }
    result.links = run.touched.size;
    result.durationMs = Math.max(0, now() - started);
    log.info('availability: swept', { ...result });
    return result;
  }

  /** Queued on the lane's one promise chain: no two runs in this process overlap. Never rejects. */
  function run(mode: AvailabilityMode, options: AvailabilityRunOptions): Promise<AvailabilityRunResult> {
    inFlight += 1;
    const task = chain.then(() => execute(mode, options));
    chain = task.catch(() => undefined);
    return task.finally(() => { inFlight -= 1; });
  }

  function isEventRunDue(nowMs = now()): boolean {
    return armed && inFlight === 0 && nowMs >= nextEventAt;
  }

  return {
    armEventRuns(nowMs = now()) {
      const r = random();
      const jitter = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1 - Number.EPSILON) : 0;
      armed = true;
      nextEventAt = nowMs + AVAILABILITY_BOOT_DELAY_MS + Math.floor(jitter * AVAILABILITY_BOOT_JITTER_MS);
    },
    isEventRunDue,
    async runEventIfDue(signal) {
      const at = now();
      if (!isEventRunDue(at)) return null;
      nextEventAt = at + AVAILABILITY_EVENT_INTERVAL_MS;
      return withDeadline(signal, AVAILABILITY_EVENT_DEADLINE_MS, child => run('event', { signal: child }));
    },
    run,
    async runDaily({ signal }) {
      const result = await withDeadline(signal, AVAILABILITY_DAILY_DEADLINE_MS, child => run('daily', { signal: child }));
      // A failed slot is not retried until tomorrow; a latched quota day is not a failure.
      if (result.ended && result.ended.reason !== 'quota_exceeded' && !signal.aborted) {
        throw new Error(`youtube-availability-daily ended (${result.ended.reason}): ${result.ended.message}`);
      }
      return result;
    },
    takeChanged() {
      const count = changed;
      changed = 0;
      return count;
    },
    dailyJobState: signal => store.readDailyJob(signal),
  };
}
