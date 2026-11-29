/**
 * "Unavailable" tags for YouTube archives made private or removed (pr2-plan.md). One instance per process, composed
 * in createD1PollRuntime beside the members-only lane and shared by the poll loop's hourly event runs and the
 * 20:05 UTC daily job. PostgreSQL never schedules it.
 *
 * What it writes: `public__stream.archive_unavailable_at` only (D1-only DDL), through @tsukimi/db/d1's
 * youtube-archive-availability module.
 *
 * - **Candidates.** Event runs: visible ended YouTube archives that ended within 48 h (at most 100). The daily run,
 *   deduplicated:
 *   - every flagged row, read in keyset pages of 1,000 (so every flagged row is re-checked by every daily run);
 *   - archives that ended within 30 days (at most 1,000, newest first; older ones are reached by the slice);
 *   - all of slice k of 16 of the visible ended YouTube archives (k = the Pacific day number mod 16), in keyset pages
 *     of 1,000, so every visible archive is re-checked within 16 days however large a slice grows.
 *   The recent selection logs 'selection capacity reached' when it reaches its limit. No cursor is stored: each run
 *   pages from the start of its ranges.
 * - **One videos.list part=status call per 50 ids** (1 unit each). For an API key a private or deleted video is
 *   omitted from the answer (oEmbed answered 403 or 404 for every id the status lane had found omitted, 2026-11-06).
 *   - Returned `private`, or with uploadStatus failed, rejected or deleted: **mark**.
 *   - Returned `public` or `unlisted` with any other upload status: **clear** a flagged row. Members-only videos are
 *     returned `public`, so they are never marked.
 *   - Omitted and not flagged: ask oEmbed. 403 (private) or 404 (removed) **marks**; 200 is logged as a
 *     contradiction; anything else leaves the row as it is. Omitted and already flagged: unchanged.
 *   - **Chunk breaker:** a chunk of 10 or more ids that returns no item, or has more than half its ids missing,
 *     leaves its missing ids unjudged (no oEmbed, no mark). Its returned items still count. A smaller chunk (a quiet
 *     48 h window, the daily list's tail) is judged id by id: each mark still needs oEmbed's own 403 or 404.
 * - **Caps per run:** new flags 20 (event) / 100 (daily), oEmbed calls 10 / 100. Clears are not capped. What a cap
 *   leaves is found again by a later run.
 * - Each chunk's marks and clears are written before the next chunk is fetched, and each is logged per row.
 * - **YOUTUBE_ARCHIVE_AVAILABILITY** is read at the start of every run: unset, '' or 'on' runs; 'dry-run' judges and
 *   counts but writes nothing; 'off' or any other value skips the run before any read.
 *
 * Budget, counted by the Pacific day each request is admitted on. Every run passes the gate first (quota mode
 * 'normal', background usage under 0.75 of the background limit, and no quota latch on the current Pacific day), and
 * every request is charged through the background admission, which refuses past the background limit.
 * - Event runs: the first waits an hour (+0-5 min jitter) after the loop starts, later ones an hour after each start,
 *   at most 2 units each, single flight with a 120 s deadline. As the boot delay equals the interval, a restarted
 *   daemon never runs sooner than the old one would have: at most one run starts an hour, 25 on a 25-hour Pacific day,
 *   however often it restarts. A run that starts just before midnight can issue both of its requests after it, so a
 *   day holds at most 26 runs' requests: 52 units. A deploy overlap lets the outgoing process start one more run
 *   (2 units per deploy); the incoming one waits its full hour.
 * - The daily job (20:05 UTC, never within 15 minutes of Pacific midnight, 15-minute deadline): ceil(n / 50) units for
 *   n deduplicated candidates, n at most min(N, F + 1,000 + S), where F is the flagged set, S the day's slice and N
 *   the visible ended YouTube archives (31,867 on 2026-11-06; S is about N / 16). F grows by at most 700 a day (the
 *   new-flag caps). serve.ts never retakes its slot within 24 hours, so a Pacific day holds at most two claims.
 * - Ceiling a Pacific day: 52 + 2 × ceil(min(N, F + 1,000 + S) / 50), plus 2 per deploy overlap. Typical (F = 0 on
 *   2026-11-06, 643 recent, S about 1,990): about 76. Worst case, every archive flagged: 52 + 2 × 638 = 1,328.
 *
 * Errors never escape: a run resolves with `ended` set, logged to the console only. Any provider, admission, D1 or
 * abort error ends the run (the writes are idempotent, so the next run converges); quota_exceeded also latches the
 * lane until the next Pacific day.
 */
import { PlatformError, youtubeAdapter, youtubeQuotaDay, type YouTubeAdapter, type YouTubeVideoStatus } from '@tsukimi/platform';
import type { ArchiveCandidate, ArchiveSelection, ArchiveWrite } from '@tsukimi/db/d1';
import { log as defaultLog } from './log';
import type { QuotaSnapshot } from './quota';
import { pacificDayNumber } from './youtube-availability';
import { createYouTubeOEmbed, type OEmbedVerdict, type YouTubeOEmbed } from './youtube-oembed';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Equal to the event interval, so no pattern of restarts runs event runs more than once an hour. */
export const ARCHIVE_BOOT_DELAY_MS = 60 * MIN;
export const ARCHIVE_BOOT_JITTER_MS = 5 * MIN;
export const ARCHIVE_EVENT_INTERVAL_MS = HOUR;
export const ARCHIVE_EVENT_DEADLINE_MS = 120_000;
export const ARCHIVE_DAILY_DEADLINE_MS = 15 * MIN;
export const ARCHIVE_EVENT_WINDOW_MS = 48 * HOUR;
export const ARCHIVE_EVENT_LIMIT = 100;
export const ARCHIVE_EVENT_MAX_OEMBED = 10;
export const ARCHIVE_EVENT_MAX_NEW_FLAGS = 20;
export const ARCHIVE_DAILY_RECENT_MS = 30 * DAY;
export const ARCHIVE_DAILY_RECENT_LIMIT = 1000;
/** Rows per keyset page of the flagged set and of the slice; each daily run reads both in full. */
export const ARCHIVE_DAILY_PAGE = 1000;
export const ARCHIVE_DAILY_MAX_OEMBED = 100;
export const ARCHIVE_DAILY_MAX_NEW_FLAGS = 100;
export const ARCHIVE_SLICE_COUNT = 16;
export const ARCHIVE_CHUNK = 50;
/** The chunk breaker applies to chunks at least this large. */
export const ARCHIVE_BREAKER_MIN_CHUNK = 10;
/** Such a chunk with no item, or more than this share of its ids missing, is unjudged. */
export const ARCHIVE_BREAKER_MISSING_SHARE = 0.5;
export const ARCHIVE_GATE_BACKGROUND_RATIO = 0.75;
const EXCLUDED_UPLOAD: ReadonlySet<string> = new Set(['failed', 'rejected', 'deleted']);
const AVAILABLE_PRIVACY: ReadonlySet<string> = new Set(['public', 'unlisted']);

export type ArchiveMode = 'event' | 'daily';

export interface ArchiveAvailabilityStore {
  selectEndedSince(fromStamp: string, limit: number, signal?: AbortSignal): Promise<ArchiveSelection>;
  /** One keyset page of slice `slice` (0..15): the rows after `after` ('' = from the start), in id order. */
  selectSlice(slice: number, after: string, limit: number, signal?: AbortSignal): Promise<ArchiveSelection>;
  /** One keyset page of the flagged rows: the rows after `after` ('' = from the start), in id order. */
  selectFlagged(after: string, limit: number, signal?: AbortSignal): Promise<ArchiveSelection>;
  /** Stamps the listed unstamped ended YouTube rows; the rows that changed. */
  mark(rowIds: readonly string[], stamp: string, signal?: AbortSignal): Promise<ArchiveWrite[]>;
  /** Clears the listed stamped rows; the rows that changed. */
  clear(rowIds: readonly string[], signal?: AbortSignal): Promise<ArchiveWrite[]>;
}

type Logger = Pick<typeof defaultLog, 'debug' | 'info' | 'warn' | 'error'>;

export interface ArchiveAvailabilityLaneDeps {
  store: ArchiveAvailabilityStore;
  /** runtime.poll.quota.snapshot, cached for 30 s. */
  quotaSnapshot: () => Promise<QuotaSnapshot>;
  /** Default: the youtubeAdapter singleton, charged through the installed background admission. */
  youtube?: Pick<YouTubeAdapter, 'fetchVideoStatuses'>;
  oembed?: YouTubeOEmbed;
  now?: () => number;
  /** Used only for the boot jitter. */
  random?: () => number;
  log?: Logger;
}

export type ArchiveEndReason =
  'quota_exceeded' | 'admission' | 'unauthorized' | 'transport' | 'provider' | 'invalid_response' | 'database' | 'aborted';

export interface ArchiveRunResult {
  mode: ArchiveMode;
  dryRun: boolean;
  /** 'disabled': the switch is off (or unrecognised); nothing was read or called. */
  skipped: null | 'gate' | 'latched' | 'disabled';
  /** The daily run's slice (0..15); null for event runs. */
  slice: number | null;
  candidates: number;
  /** Flagged rows read by a daily run (all of them); 0 for event runs. */
  flagged: number;
  /** A selection had more rows than its limit. */
  truncated: boolean;
  units: number;
  /** Privacy status of the returned items. */
  privacy: { public: number; unlisted: number; private: number; other: number };
  missing: number;
  unjudgedChunks: number;
  oembed: number;
  oembedVerdicts: Record<OEmbedVerdict, number>;
  oembedCapped: number;
  /** Rows marked (or, in a dry run, that would have been). */
  marked: number;
  cleared: number;
  flagsCapped: number;
  ended: null | { reason: ArchiveEndReason; message: string };
  durationMs: number;
}

export interface ArchiveAvailabilityLane {
  armEventRuns(nowMs?: number): void;
  isEventRunDue(nowMs?: number): boolean;
  runEventIfDue(signal: AbortSignal): Promise<ArchiveRunResult | null>;
  runDaily(options: { signal: AbortSignal }): Promise<ArchiveRunResult>;
  takeChanged(): number;
}

/** The 27-character D1 timestamp form. */
function d1Stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
}

function archiveSwitch(raw = process.env.YOUTUBE_ARCHIVE_AVAILABILITY): { setting: 'on' | 'dry-run' | 'off'; known: boolean } {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'on') return { setting: 'on', known: true };
  if (value === 'dry-run') return { setting: 'dry-run', known: true };
  return { setting: 'off', known: value === 'off' };
}

class RunEnd {
  constructor(readonly reason: ArchiveEndReason, readonly error: unknown) {}
}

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

function withDeadline<T>(parent: AbortSignal, ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error(`archive availability: run deadline of ${ms} ms passed`)), ms);
  timer.unref?.();
  return work(AbortSignal.any([parent, deadline.signal])).finally(() => clearTimeout(timer));
}

function emptyResult(mode: ArchiveMode, dryRun: boolean): ArchiveRunResult {
  return {
    mode, dryRun, skipped: null, slice: null, candidates: 0, flagged: 0, truncated: false, units: 0,
    privacy: { public: 0, unlisted: 0, private: 0, other: 0 }, missing: 0, unjudgedChunks: 0,
    oembed: 0, oembedVerdicts: { available: 0, private: 0, removed: 0, unjudged: 0 }, oembedCapped: 0,
    marked: 0, cleared: 0, flagsCapped: 0, ended: null, durationMs: 0,
  };
}

export function createArchiveAvailabilityLane(deps: ArchiveAvailabilityLaneDeps): ArchiveAvailabilityLane {
  const { store, quotaSnapshot } = deps;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const log = deps.log ?? defaultLog;
  const youtube = () => deps.youtube ?? youtubeAdapter;
  const oembed = deps.oembed ?? createYouTubeOEmbed();

  // Process-local state: lost on restart, which only costs a re-check.
  let armed = false;
  let nextEventAt = Infinity;
  let inFlight = 0;
  let chain: Promise<unknown> = Promise.resolve();
  let changed = 0;
  let quotaLatchedDay: string | null = null;

  interface Run {
    mode: ArchiveMode;
    signal: AbortSignal;
    dryRun: boolean;
    result: ArchiveRunResult;
    maxOEmbed: number;
    maxNewFlags: number;
    loggedCaps: Set<string>;
  }

  function gateOpen(snapshot: QuotaSnapshot): boolean {
    const ratio = snapshot?.backgroundUnitsUsed / snapshot?.backgroundLimit;
    return snapshot?.mode === 'normal' && Number.isFinite(ratio) && ratio >= 0 && ratio < ARCHIVE_GATE_BACKGROUND_RATIO;
  }

  async function database<T>(run: Run, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    try {
      return await untilAborted(() => call(run.signal), run.signal);
    } catch (error) {
      throw new RunEnd(run.signal.aborted ? 'aborted' : 'database', error);
    }
  }

  async function fetchStatuses(run: Run, ids: string[]): Promise<YouTubeVideoStatus[]> {
    const { signal } = run;
    // The Pacific day this request is admitted against, read before admission: a refusal that lands after midnight
    // belongs to it and must not latch the fresh day.
    const requestDay = youtubeQuotaDay(new Date(now()));
    let dispatched = false;
    run.result.units += 1;
    try {
      const page = await untilAborted(() => youtube().fetchVideoStatuses(ids, { signal, onDispatch: () => { dispatched = true; } }), signal);
      if (!page || !Array.isArray(page.items)) throw new PlatformError('YouTube returned an invalid video status page');
      return page.items;
    } catch (error) {
      if (signal.aborted) throw new RunEnd('aborted', error);
      if (!(error instanceof PlatformError)) throw new RunEnd(dispatched ? 'transport' : 'admission', error);
      if (error.code === 'quota_exceeded') {
        quotaLatchedDay = requestDay;
        throw new RunEnd('quota_exceeded', error);
      }
      if (error.code === 'unauthorized') throw new RunEnd('unauthorized', error);
      if (error.code === 'transport_unhealthy') throw new RunEnd('transport', error);
      if (error.code === undefined && error.message === 'YouTube returned an invalid video status page') throw new RunEnd('invalid_response', error);
      throw new RunEnd('provider', error);
    }
  }

  function capLog(run: Run, key: string, line: string, fields: Record<string, unknown>, level: 'info' | 'warn'): void {
    if (run.loggedCaps.has(key)) return;
    run.loggedCaps.add(key);
    log[level](line, { mode: run.mode, ...fields });
  }

  async function write(run: Run, kind: 'mark' | 'clear', rows: Array<{ row: ArchiveCandidate; reason: string }>): Promise<void> {
    if (rows.length === 0) return;
    if (run.dryRun) {
      if (kind === 'mark') run.result.marked += rows.length;
      else run.result.cleared += rows.length;
      return;
    }
    const ids = rows.map(r => r.row.rowId);
    const done = kind === 'mark'
      ? await database(run, signal => store.mark(ids, d1Stamp(now()), signal))
      : await database(run, signal => store.clear(ids, signal));
    changed += done.length;
    const reasons = new Map(rows.map(r => [r.row.rowId, r.reason]));
    for (const w of done) {
      if (kind === 'mark') {
        run.result.marked += 1;
        log.info('archive availability: marked', { mode: run.mode, rowId: w.rowId, videoId: w.videoId, reason: reasons.get(w.rowId) ?? null });
      } else {
        run.result.cleared += 1;
        log.info('archive availability: cleared', { mode: run.mode, rowId: w.rowId, videoId: w.videoId, privacyStatus: reasons.get(w.rowId) ?? null });
      }
    }
  }

  /** Room left under the run's new-flag cap; the rest are counted as capped. */
  function admitMarks<T>(run: Run, wanted: T[]): T[] {
    const room = Math.max(0, run.maxNewFlags - run.result.marked);
    if (wanted.length > room) {
      run.result.flagsCapped += wanted.length - room;
      capLog(run, 'flags', 'archive availability: new-flag cap reached', { cap: run.maxNewFlags }, 'warn');
    }
    return wanted.slice(0, room);
  }

  async function judgeChunk(run: Run, chunk: ArchiveCandidate[]): Promise<void> {
    const items = await fetchStatuses(run, chunk.map(c => c.videoId));
    const byId = new Map(items.map(item => [item.id, item]));
    const toMark: Array<{ row: ArchiveCandidate; reason: string }> = [];
    const toClear: Array<{ row: ArchiveCandidate; reason: string }> = [];
    const missing: ArchiveCandidate[] = [];
    for (const row of chunk) {
      const item = byId.get(row.videoId);
      if (!item) { missing.push(row); continue; }
      const privacy = item.privacyStatus;
      if (privacy === 'public' || privacy === 'unlisted' || privacy === 'private') run.result.privacy[privacy] += 1;
      else run.result.privacy.other += 1;
      const excludedUpload = item.uploadStatus !== null && EXCLUDED_UPLOAD.has(item.uploadStatus);
      if (privacy === 'private' || excludedUpload) {
        if (!row.unavailable) toMark.push({ row, reason: privacy === 'private' ? 'private' : `upload_${item.uploadStatus}` });
      } else if (privacy !== null && AVAILABLE_PRIVACY.has(privacy)) {
        if (row.unavailable) toClear.push({ row, reason: privacy });
      }
    }
    run.result.missing += missing.length;
    await write(run, 'clear', toClear);
    await write(run, 'mark', admitMarks(run, toMark));

    const unflagged = missing.filter(row => !row.unavailable);
    if (unflagged.length === 0) return;
    if (chunk.length >= ARCHIVE_BREAKER_MIN_CHUNK && (items.length === 0 || missing.length > chunk.length * ARCHIVE_BREAKER_MISSING_SHARE)) {
      run.result.unjudgedChunks += 1;
      log.warn('archive availability: chunk breaker', { mode: run.mode, ids: chunk.length, returned: items.length, missing: missing.length });
      return;
    }
    const confirmed: Array<{ row: ArchiveCandidate; reason: string }> = [];
    for (const row of unflagged) {
      if (run.result.marked + confirmed.length >= run.maxNewFlags) {
        run.result.flagsCapped += 1;
        capLog(run, 'flags', 'archive availability: new-flag cap reached', { cap: run.maxNewFlags }, 'warn');
        continue;
      }
      if (run.result.oembed >= run.maxOEmbed) {
        run.result.oembedCapped += 1;
        capLog(run, 'oembed', 'archive availability: oEmbed cap reached', { cap: run.maxOEmbed }, 'info');
        continue;
      }
      run.result.oembed += 1;
      let verdict: OEmbedVerdict, status: number | null;
      try {
        ({ verdict, status } = await untilAborted(() => oembed.check(row.videoId, run.signal), run.signal));
      } catch (error) {
        // check() rejects only on a caller abort; anything else is a confirmer fault, ended as provider.
        throw new RunEnd(run.signal.aborted ? 'aborted' : 'provider', error);
      }
      run.result.oembedVerdicts[verdict] += 1;
      if (verdict === 'private' || verdict === 'removed') confirmed.push({ row, reason: `oembed_${status}` });
      else if (verdict === 'available') {
        log.warn('archive availability: omitted but oEmbed answers 200', { mode: run.mode, rowId: row.rowId, videoId: row.videoId });
      }
    }
    await write(run, 'mark', confirmed);
  }

  async function candidates(run: Run): Promise<ArchiveCandidate[]> {
    const at = now();
    // Event and recent rows left out are in later selections anyway (the next runs, the slice).
    const capacity = (selection: 'event' | 'recent', limit: number, got: ArchiveSelection) => {
      if (!got.truncated) return;
      run.result.truncated = true;
      log.info('archive availability: selection capacity reached', { mode: run.mode, selection, limit });
    };
    if (run.mode === 'event') {
      const recent = await database(run, signal => store.selectEndedSince(d1Stamp(at - ARCHIVE_EVENT_WINDOW_MS), ARCHIVE_EVENT_LIMIT, signal));
      capacity('event', ARCHIVE_EVENT_LIMIT, recent);
      return recent.rows;
    }
    const slice = pacificDayNumber(at) % ARCHIVE_SLICE_COUNT;
    run.result.slice = slice;
    const seen = new Set<string>();
    const out: ArchiveCandidate[] = [];
    const add = (selection: ArchiveSelection) => {
      for (const row of selection.rows) {
        if (seen.has(row.rowId)) continue;
        seen.add(row.rowId);
        out.push(row);
      }
    };
    /** Reads every keyset page of a range. The store checks that each page is in id order and after its cursor, so the
     * cursor always advances and the loop ends with the range. */
    const allPages = async (read: (after: string, signal: AbortSignal) => Promise<ArchiveSelection>): Promise<number> => {
      let after = '', count = 0;
      for (;;) {
        const page = await database(run, signal => read(after, signal));
        add(page);
        count += page.rows.length;
        const last = page.rows.at(-1);
        if (!page.truncated) return count;
        if (!last || last.rowId <= after) throw new RunEnd('database', new Error('archive availability: a keyset page did not advance'));
        after = last.rowId;
      }
    };
    run.result.flagged = await allPages((after, signal) => store.selectFlagged(after, ARCHIVE_DAILY_PAGE, signal));
    const recent = await database(run, signal => store.selectEndedSince(d1Stamp(at - ARCHIVE_DAILY_RECENT_MS), ARCHIVE_DAILY_RECENT_LIMIT, signal));
    capacity('recent', ARCHIVE_DAILY_RECENT_LIMIT, recent);
    add(recent);
    await allPages((after, signal) => store.selectSlice(slice, after, ARCHIVE_DAILY_PAGE, signal));
    return out;
  }

  async function execute(mode: ArchiveMode, signal: AbortSignal): Promise<ArchiveRunResult> {
    const started = now();
    const toggle = archiveSwitch();
    const result = emptyResult(mode, toggle.setting === 'dry-run');
    const run: Run = {
      mode, signal, dryRun: result.dryRun, result, loggedCaps: new Set(),
      maxOEmbed: mode === 'event' ? ARCHIVE_EVENT_MAX_OEMBED : ARCHIVE_DAILY_MAX_OEMBED,
      maxNewFlags: mode === 'event' ? ARCHIVE_EVENT_MAX_NEW_FLAGS : ARCHIVE_DAILY_MAX_NEW_FLAGS,
    };
    try {
      if (signal.aborted) throw new RunEnd('aborted', signal.reason);
      if (toggle.setting === 'off') {
        result.skipped = 'disabled';
        if (!toggle.known) {
          log.warn('archive availability: unknown YOUTUBE_ARCHIVE_AVAILABILITY value; the lane stays off', { mode,
            value: String(process.env.YOUTUBE_ARCHIVE_AVAILABILITY ?? '').slice(0, 32), accepted: ['on', 'dry-run', 'off'] });
        }
      } else if (quotaLatchedDay === youtubeQuotaDay(new Date(now()))) {
        result.skipped = 'latched';
      } else {
        const snapshot = await database(run, () => quotaSnapshot());
        if (!gateOpen(snapshot)) result.skipped = 'gate';
      }
      if (result.skipped === null) {
        const rows = await candidates(run);
        result.candidates = rows.length;
        for (let i = 0; i < rows.length; i += ARCHIVE_CHUNK) await judgeChunk(run, rows.slice(i, i + ARCHIVE_CHUNK));
      }
    } catch (error) {
      const end = error instanceof RunEnd ? error : new RunEnd(signal.aborted ? 'aborted' : 'database', error);
      result.ended = { reason: end.reason, message: message(end.error) };
      log.error('archive availability: run ended', end.error, { mode, reason: end.reason });
    }
    result.durationMs = Math.max(0, now() - started);
    log.info('archive availability: swept', { ...result });
    return result;
  }

  /** Queued on the lane's one promise chain: no two runs in this process overlap. Never rejects. */
  function run(mode: ArchiveMode, signal: AbortSignal): Promise<ArchiveRunResult> {
    inFlight += 1;
    const task = chain.then(() => execute(mode, signal));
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
      nextEventAt = nowMs + ARCHIVE_BOOT_DELAY_MS + Math.floor(jitter * ARCHIVE_BOOT_JITTER_MS);
    },
    isEventRunDue,
    async runEventIfDue(signal) {
      const at = now();
      if (!isEventRunDue(at)) return null;
      nextEventAt = at + ARCHIVE_EVENT_INTERVAL_MS;
      return withDeadline(signal, ARCHIVE_EVENT_DEADLINE_MS, child => run('event', child));
    },
    async runDaily({ signal }) {
      const result = await withDeadline(signal, ARCHIVE_DAILY_DEADLINE_MS, child => run('daily', child));
      // A failed slot is not retried until tomorrow; a latched quota day is not a failure.
      if (result.ended && result.ended.reason !== 'quota_exceeded' && !signal.aborted) {
        throw new Error(`youtube-archive-availability-daily ended (${result.ended.reason}): ${result.ended.message}`);
      }
      return result;
    },
    takeChanged() {
      const count = changed;
      changed = 0;
      return count;
    },
  };
}
