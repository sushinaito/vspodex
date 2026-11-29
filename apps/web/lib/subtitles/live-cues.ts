/**
 * Live subtitle lines from the live-subtitle hub's viewer socket
 * (cloudflare/live-subs, `GET /api/live-subs/youtube/<videoId>`). Pure
 * helpers; the socket itself lives in the subtitle rail (_subtitles.tsx).
 *
 * The hub sends a `state` frame when a viewer connects and whenever the
 * session changes, then each line twice: JA only first (`cue-ja`), and again
 * with its zh-Hant translation (`cue`) a moment later. Both carry the same
 * start and end, in milliseconds of the YouTube player's own clock, so the
 * rail's player-time lookup works unchanged. Each job numbers its lines from
 * 1, so the start time, not `seq`, identifies a line across jobs and
 * reconnects.
 */

export interface LiveCue {
  /** start, ms of player time */
  s: number;
  /** end, ms of player time */
  e: number;
  ja: string;
  zh: string;
  /**
   * Player time (ms) when this cue's first line reached the page. A player at
   * the live edge has already played the words by then, so the rail shows the
   * line from its arrival (liveDisplayCues), as live TV captions do.
   */
  at?: number;
  /**
   * Display start (ms of player time), assigned once when the cue first
   * arrives (scheduleStart) and never moved: later lines, translations and
   * missed older lines cannot rewrite what the rail has already shown.
   */
  ds?: number;
}

/** A cue as the rail shows it. */
export type ShownLiveCue = Omit<LiveCue, 'at' | 'ds'>;

/** Cues kept per page: about 3 h of speech at one line every 3 s. */
export const LIVE_CUE_CAP = 4000;
/** Characters kept per line. The hub sends at most 300. */
export const LIVE_TEXT_MAX = 300;
/** A frame larger than this is not one the hub would send. */
const MAX_FRAME_CHARS = 8192;
/** A single cue longer than this is not speech. */
const MAX_CUE_MS = 60_000;
/** Player time stays far below this (about 115 days). */
const MAX_TIME_MS = 1e10;

const RECONNECT_BASE_MS = 5_000;
const RECONNECT_MAX_MS = 60_000;
/** Stop retrying after this long without being served. */
export const LIVE_GIVE_UP_MS = 20 * 60_000;
/**
 * A cue first seen this long after it was spoken is dropped: it was missed
 * (a reconnect, a late join) and is no longer worth showing. Lines normally
 * arrive 5–12 s after they start.
 */
export const LIVE_STALE_MS = 20_000;
/** Lines are shown at least this far apart... */
const MIN_SHOW_MS = 1_500;
/** ...and start at most this far behind their arrival; a line that cannot shares the previous slot. */
const MAX_LAG_MS = 3_000;

/** One socket frame as a cue, or null for anything else (other message types, malformed or hostile input). */
export function parseLiveCueMessage(data: unknown): LiveCue | null {
  if (typeof data !== 'string' || data.length > MAX_FRAME_CHARS) return null;
  let m: unknown;
  try {
    m = JSON.parse(data);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const o = m as Record<string, unknown>;
  if (o.type !== 'cue' && o.type !== 'cue-ja') return null;
  const { s, e, ja } = o;
  const zh = o.type === 'cue' ? o.zh : '';
  if (typeof s !== 'number' || typeof e !== 'number' || !Number.isFinite(s) || !Number.isFinite(e)) return null;
  if (typeof ja !== 'string' || typeof zh !== 'string') return null;
  const start = Math.round(s);
  const end = Math.round(e);
  if (start < 0 || end <= start || end - start > MAX_CUE_MS || end > MAX_TIME_MS) return null;
  const jaText = ja.trim().slice(0, LIVE_TEXT_MAX);
  const zhText = zh.trim().slice(0, LIVE_TEXT_MAX);
  if (!jaText && !zhText) return null;
  return { s: start, e: end, ja: jaText, zh: zhText };
}

/** Index of the first cue whose start is >= s. */
function lowerBound(cues: readonly LiveCue[], s: number): number {
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid]!.s < s) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Display start for a cue arriving now, inside its own window: from its
 * arrival (or its spoken start, if the player is behind it) to MAX_LAG_MS
 * later. It takes the earliest point in that window at least MIN_SHOW_MS
 * from every existing slot. When the window has no such point (a burst), it
 * shares the latest slot inside the window (a merged line), so a burst never
 * squeezes a line to nothing. That slot starts at or after the arrival, so
 * sharing it never changes a line already shown. Slots outside the window
 * are ignored: a distant slot (a future-dated frame, or a later line that
 * arrived first while the player was behind) cannot capture later lines.
 */
function scheduleStart(cues: readonly LiveCue[], s: number, at: number | undefined): number {
  const base = at != null && at > s ? at : s;
  const end = base + MAX_LAG_MS;
  const near: number[] = [];
  for (const c of cues) {
    if (c.ds != null && c.ds > base - MIN_SHOW_MS && c.ds < end + MIN_SHOW_MS) near.push(c.ds);
  }
  near.sort((a, b) => a - b);
  const free = (t: number) => near.every((d) => Math.abs(t - d) >= MIN_SHOW_MS);
  if (free(base)) return base;
  for (const d of near) {
    const t = d + MIN_SHOW_MS;
    if (t > end) break;
    if (t >= base && free(t)) return t;
  }
  let shared = base;
  for (const d of near) if (d >= base && d <= end) shared = d;
  return shared;
}

/**
 * Upsert a cue by its spoken start. Returns a new array sorted by spoken
 * start with no overlapping spoken times, or `cues` itself when the cue
 * changes nothing (or is a stale first sighting, LIVE_STALE_MS). A new cue
 * gets its display slot here, once; an update keeps the cue's first arrival
 * and slot, and a later JA-only line never erases a translation. Beyond
 * `cap`, the oldest cues are dropped. Never mutates its input.
 */
export function mergeLiveCue(cues: readonly LiveCue[], incoming: LiveCue, cap = LIVE_CUE_CAP): LiveCue[] {
  const i = lowerBound(cues, incoming.s);
  const same = cues[i]?.s === incoming.s ? cues[i]! : null;
  if (!same && incoming.at != null && incoming.at - incoming.s > LIVE_STALE_MS) return cues as LiveCue[];
  const at = same ? (same.at ?? incoming.at) : incoming.at;
  const ds = same ? (same.ds ?? scheduleStart(cues, incoming.s, at)) : scheduleStart(cues, incoming.s, at);
  const merged: LiveCue = {
    s: incoming.s,
    e: incoming.e,
    ja: incoming.ja || (same?.ja ?? ''),
    zh: incoming.zh || (same?.zh ?? ''),
    ...(at == null ? {} : { at }),
    ds,
  };
  const next = cues[same ? i + 1 : i];
  if (next && merged.e > next.s) merged.e = next.s;
  if (same && same.e === merged.e && same.ja === merged.ja && same.zh === merged.zh && same.at === merged.at && same.ds === merged.ds) {
    return cues as LiveCue[];
  }

  const out = cues.slice();
  out.splice(i, same ? 1 : 0, merged);
  const prev = out[i - 1];
  if (prev && prev.e > merged.s) out[i - 1] = { ...prev, e: merged.s };
  return out.length > cap ? out.slice(out.length - cap) : out;
}

const joinText = (a: string, b: string) => (a && b ? `${a} ${b}` : a || b).slice(0, LIVE_TEXT_MAX * 2);

/**
 * The cues as the rail shows them: one item per display slot, in slot
 * order. Cues sharing a slot are merged into one line. Each item lasts as
 * long as its speech (its longest cue) and ends by the next slot, so items
 * are sorted and non-overlapping for the rail's binary search. A cue with no
 * slot (not merged through mergeLiveCue) is shown from its arrival or start.
 */
export function liveDisplayCues(cues: readonly LiveCue[]): ShownLiveCue[] {
  const slotted = cues.map((c) => ({
    ds: c.ds ?? (c.at != null && c.at > c.s ? c.at : c.s),
    s: c.s,
    dur: c.e - c.s,
    ja: c.ja,
    zh: c.zh,
  }));
  slotted.sort((a, b) => a.ds - b.ds || a.s - b.s);
  const items: ShownLiveCue[] = [];
  for (const c of slotted) {
    const last = items.at(-1);
    if (last && last.s === c.ds) {
      last.e = Math.max(last.e, c.ds + c.dur);
      last.ja = joinText(last.ja, c.ja);
      last.zh = joinText(last.zh, c.zh);
    } else {
      items.push({ s: c.ds, e: c.ds + c.dur, ja: c.ja, zh: c.zh });
    }
  }
  for (let k = 0; k + 1 < items.length; k += 1) {
    if (items[k]!.e > items[k + 1]!.s) items[k]!.e = items[k + 1]!.s;
  }
  return items;
}

/** What the hub says about this stream's live subtitles (rules.ts, ViewerState). */
export type LiveFeedState = 'starting' | 'live' | 'busy' | 'unavailable' | 'budget' | 'ended' | 'ineligible' | 'off';
const LIVE_STATES: ReadonlySet<string> = new Set(['starting', 'live', 'busy', 'unavailable', 'budget', 'ended', 'ineligible', 'off']);
/** The hub's close code for each refusal (rules.ts, CLOSE). */
const CLOSE_STATES: Readonly<Record<number, LiveFeedState>> = {
  4402: 'budget',
  4403: 'off',
  4404: 'ineligible',
  4410: 'ended',
  4429: 'busy',
  4503: 'unavailable',
};

/** A `state` frame from the hub, or null for anything else. */
export function parseLiveState(data: unknown): LiveFeedState | null {
  if (typeof data !== 'string' || data.length > MAX_FRAME_CHARS) return null;
  let m: unknown;
  try {
    m = JSON.parse(data);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const o = m as Record<string, unknown>;
  if (o.type !== 'state' || typeof o.state !== 'string' || !LIVE_STATES.has(o.state)) return null;
  return o.state as LiveFeedState;
}

/**
 * The refusal a hub close code stands for, or null for any other close. The
 * hub sends the state frame first and the page acts on that; the code is the
 * fallback for a frame that was lost.
 */
export function liveStateForClose(code: number): LiveFeedState | null {
  return CLOSE_STATES[code] ?? null;
}

/**
 * What the page does next. `stop`: the hub will not serve this stream on this
 * page (switched off, not eligible, ended, cap spent). `slow`: it may later
 * (another stream is running, or the runner is away). `fast`: the connection
 * just dropped.
 */
export type LiveRetry = 'stop' | 'slow' | 'fast';
export function liveRetryFor(state: LiveFeedState | null): LiveRetry {
  if (state === 'off' || state === 'ineligible' || state === 'ended' || state === 'budget') return 'stop';
  if (state === 'busy' || state === 'unavailable') return 'slow';
  return 'fast';
}

const SLOW_RECONNECT_BASE_MS = 30_000;
const SLOW_RECONNECT_MAX_MS = 120_000;

/**
 * Delay before reconnect attempt `attempt` (0-based): 5 s doubling to 60 s
 * after a dropped connection, 30 s doubling to 2 minutes after a temporary
 * refusal; never past the end of the outage budget. Null once live subtitles
 * have not been served for LIVE_GIVE_UP_MS, so a tab left open after the feed
 * ends stops knocking. The caller checks the budget again when the attempt
 * runs.
 */
export function liveReconnectDelay(attempt: number, unavailableMs: number, pace: 'fast' | 'slow' = 'fast'): number | null {
  if (unavailableMs >= LIVE_GIVE_UP_MS) return null;
  const [base, max] = pace === 'slow' ? [SLOW_RECONNECT_BASE_MS, SLOW_RECONNECT_MAX_MS] : [RECONNECT_BASE_MS, RECONNECT_MAX_MS];
  return Math.min(base * 2 ** Math.min(attempt, 10), max, LIVE_GIVE_UP_MS - unavailableMs);
}
