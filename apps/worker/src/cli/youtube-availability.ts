/**
 * Members-only tags, by hand (design 2026-11-05 §4 and §8, contract-pr1 §2.3):
 *
 *   tsukimi-worker youtube-availability --mode run|daily|backfill-members
 *     [--channel <slug>]... [--max-units N] [--dry-run] [--state <file>]
 *
 * - `run` is one event run (page 1 of the links with fresh scheduled, live or
 *   recently ended rows); `daily` is the daily job's work; `backfill-members`
 *   walks every link's UUMO playlist and only ever sets.
 * - `--max-units` (1..300; defaults run 10, daily 150, backfill-members 150) caps
 *   the YouTube units: every playlist page attempt costs one. A backfill needs at
 *   least 20: it starts a link only when the units left cover a whole walk.
 * - `--dry-run` still reads and calls the API, but writes no row and no state.
 * - `--state <file>` (backfill-members only, version 2) holds an entry for each
 *   link a run reached: `done` once its walk was judged, the new flags it counted
 *   toward its channel's 200 and, for a link not done, the ids of a set call not
 *   yet acknowledged (`pending`). A link is walked and judged whole within one
 *   run, so a link a run did not finish (its unit cap, a transient error, an
 *   interruption) is walked again from page 1 next time. Any other version is
 *   refused before any provider call (version 1 existed only in an unreleased
 *   draft of this CLI and was never run). Run one backfill per state file at a
 *   time: two would each write their own counts. Do not delete or edit entries: that drops
 *   the counted flags and pending ids that keep a channel within 200. It is written atomically (temporary file, then rename) before every
 *   set call, with that call's video ids as the link's `pending` (moved into its
 *   count once the call is acknowledged), and after every finished link. A rerun
 *   sends pending ids that are still unflagged again without counting them twice.
 *
 * Native D1 only. It refuses before any provider call while the daily job is
 * running (a 'running' row under 90 minutes old), a backfill before the daily
 * job's latest status is 'ok', and any run without background headroom for its
 * whole --max-units (quota mode 'normal' and used + maxUnits under 0.75 of the
 * background limit). It runs on the process's own lane, so in this process it
 * never overlaps another run. An overlap with the daemon (its event runs, or a
 * daily walk that starts during a backfill) is idempotent and costs at most a few
 * duplicate units: a trip marker either process saves holds the other's sets too,
 * because the set statement checks the stored marker itself, and a clear removes
 * only the marker its own run saw before fetching that link's page 1.
 *
 * 'ok' is not proof that the daily job read a page: a run the lane skipped (the
 * quota gate, the Pacific-day quota latch, YOUTUBE_AVAILABILITY=off) or that hit
 * quota_exceeded also finishes 'ok'. Before a backfill, confirm a daemon
 * "availability: swept" line with skipped null and pages > 0, and read its
 * "availability: members probe" line.
 *
 * YOUTUBE_AVAILABILITY (off | dry-run | on, default on) applies here too: the
 * lane reads it at the start of every run.
 */
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { log } from '../lib/log';
import { pushRevalidate } from '../lib/revalidate';
import type { QuotaSnapshot } from '../lib/quota';
import {
  GATE_BACKGROUND_RATIO,
  MAX_UNITS_LIMIT,
  WALK_MAX_PAGES,
  type AvailabilityRunResult,
  type MembersBackfillCursor,
  type YouTubeAvailabilityLane,
} from '../lib/youtube-availability';

const USAGE = 'usage: tsukimi-worker youtube-availability --mode run|daily|backfill-members '
  + '[--channel <slug>]... [--max-units 1-300] [--dry-run] [--state <file>, backfill-members only]';
const MODES = ['run', 'daily', 'backfill-members'] as const;
const DEFAULT_MAX_UNITS: Readonly<Record<YouTubeAvailabilityArgs['mode'], number>> = { run: 10, daily: 150, 'backfill-members': 150 };
const SLUG = /^[a-z0-9-]{1,64}$/;
/** A 'running' daily row older than this is a dead container's: the run itself stops at 15 minutes (the slot is
 *  never retaken within 24 hours, serve.ts). */
const STALE_RUNNING_MS = 90 * 60_000;

export interface YouTubeAvailabilityArgs {
  /** 'run' maps to the lane's 'event' mode. */
  mode: 'run' | 'daily' | 'backfill-members';
  channelSlugs: string[];
  maxUnits: number;
  dryRun: boolean;
  statePath: string | null;
}

function refuse(reason: string): never {
  throw new Error(`youtube-availability: ${reason}; ${USAGE}`);
}

/** Throws before any I/O on a malformed, unknown or PR 2 argument. */
export function parseYouTubeAvailabilityArgs(args: readonly string[]): YouTubeAvailabilityArgs {
  let mode: YouTubeAvailabilityArgs['mode'] | undefined;
  let maxUnits: number | undefined;
  let statePath: string | undefined;
  let dryRun = false;
  const channelSlugs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    const value = () => {
      if (i + 1 >= args.length) refuse(`${key} needs a value`);
      return args[++i]!;
    };
    if (key === '--mode' && mode === undefined) {
      const raw = value();
      if (!(MODES as readonly string[]).includes(raw)) refuse(`unknown mode ${JSON.stringify(raw)}`);
      mode = raw as YouTubeAvailabilityArgs['mode'];
    } else if (key === '--channel') {
      const slug = value();
      if (!SLUG.test(slug)) refuse(`invalid channel slug ${JSON.stringify(slug)}`);
      if (!channelSlugs.includes(slug)) channelSlugs.push(slug);
    } else if (key === '--max-units' && maxUnits === undefined) {
      const raw = value();
      const parsed = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
      if (!(parsed >= 1 && parsed <= MAX_UNITS_LIMIT)) refuse(`--max-units must be an integer in 1..${MAX_UNITS_LIMIT}`);
      maxUnits = parsed;
    } else if (key === '--state' && statePath === undefined) {
      statePath = value();
      if (statePath === '') refuse('--state needs a file path');
    } else if (key === '--dry-run' && !dryRun) {
      dryRun = true;
    } else {
      refuse(`invalid argument ${JSON.stringify(key)}`);
    }
  }
  if (!mode) refuse('--mode is required');
  if (statePath !== undefined && mode !== 'backfill-members') refuse('--state is for --mode backfill-members only');
  if (mode === 'backfill-members' && maxUnits !== undefined && maxUnits < WALK_MAX_PAGES) {
    refuse(`--max-units for backfill-members must be at least ${WALK_MAX_PAGES}, one whole walk`);
  }
  return { mode, channelSlugs, maxUnits: maxUnits ?? DEFAULT_MAX_UNITS[mode], dryRun, statePath: statePath ?? null };
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** `pending`, when present: the 1-50 distinct video ids of the set call last sent. */
function isPending(value: unknown): boolean {
  return Array.isArray(value) && value.length >= 1 && value.length <= 50 && new Set(value).size === value.length
    && value.every(id => typeof id === 'string' && VIDEO_ID.test(id));
}

function isCursor(value: unknown): value is MembersBackfillCursor {
  if (!value || typeof value !== 'object' || (value as { version?: unknown }).version !== 2) return false;
  const links = (value as { links?: unknown }).links;
  if (!links || typeof links !== 'object' || Array.isArray(links)) return false;
  return Object.values(links).every(entry => {
    const e = entry as Record<string, unknown> | null;
    return !!e && typeof e === 'object' && typeof e.done === 'boolean'
      && Number.isSafeInteger(e.newFlags) && (e.newFlags as number) >= 0
      && (e.pending === undefined || isPending(e.pending));
  });
}

async function readCursor(path: string): Promise<MembersBackfillCursor> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { version: 2, links: {} };
    throw new Error(`youtube-availability: cannot read the state file ${path}`, { cause: error });
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) {
    throw new Error(`youtube-availability: the state file ${path} is not JSON; nothing was run`, { cause: error });
  }
  const version = (parsed as { version?: unknown } | null)?.version;
  if (version !== 2) throw new Error(`youtube-availability: unknown state file version in ${path}; nothing was run`);
  if (!isCursor(parsed)) throw new Error(`youtube-availability: malformed state file ${path}; nothing was run`);
  return parsed;
}

async function writeCursor(path: string, cursor: MembersBackfillCursor): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(cursor, null, 2) + '\n', 'utf8');
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** Parse "YYYY-MM-DDTHH:MM:SS.ffffffZ" (or any ISO form) to ms; NaN when unusable. */
function stampMs(stamp: string | null): number {
  return stamp === null ? NaN : Date.parse(stamp);
}

export async function runYouTubeAvailability(options: {
  signal: AbortSignal;
  lane: YouTubeAvailabilityLane;
  quotaSnapshot: () => Promise<QuotaSnapshot>;
  args: readonly string[];
  now?: () => number;
}): Promise<AvailabilityRunResult> {
  const { signal, lane, quotaSnapshot } = options;
  const now = options.now ?? Date.now;
  const args = parseYouTubeAvailabilityArgs(options.args);
  const cursor = args.statePath === null ? undefined : await readCursor(args.statePath);

  const job = await lane.dailyJobState(signal);
  // A 'running' row with no usable start counts as fresh: refuse rather than guess.
  const startedMs = stampMs(job.startedAt);
  if (job.status === 'running' && !(now() - startedMs >= STALE_RUNNING_MS)) {
    throw new Error(`youtube-availability: the youtube-availability-daily job is running (started ${job.startedAt ?? 'at an unknown time'}); nothing was run`);
  }
  if (args.mode === 'backfill-members' && job.status !== 'ok') {
    throw new Error(`youtube-availability: backfill-members waits for an 'ok' youtube-availability-daily run (latest status: ${job.status ?? 'none'}); nothing was run`);
  }
  const quota = await quotaSnapshot();
  if (quota.mode !== 'normal') {
    throw new Error(`youtube-availability: the YouTube quota mode is ${quota.mode}, not normal; nothing was run`);
  }
  if (!(quota.backgroundUnitsUsed + args.maxUnits < GATE_BACKGROUND_RATIO * quota.backgroundLimit)) {
    throw new Error(`youtube-availability: not enough background quota headroom for ${args.maxUnits} units `
      + `(${quota.backgroundUnitsUsed} of ${quota.backgroundLimit} used; the line is ${GATE_BACKGROUND_RATIO}); nothing was run`);
  }

  const statePath = args.statePath;
  const result = await lane.run(args.mode === 'run' ? 'event' : args.mode, {
    signal,
    maxUnits: args.maxUnits,
    dryRun: args.dryRun,
    ...(args.channelSlugs.length > 0 ? { channelSlugs: args.channelSlugs } : {}),
    ...(cursor ? { cursor } : {}),
    ...(cursor && statePath !== null && !args.dryRun ? { onProgress: (next: MembersBackfillCursor) => writeCursor(statePath, next) } : {}),
  });
  // result.dryRun also covers YOUTUBE_AVAILABILITY=dry-run, which the lane applies on its own.
  if (!result.dryRun && result.set + result.cleared > 0) await pushRevalidate(['streams', 'list-all-channels']);
  log.info('youtube-availability: done', { ...result });
  if (result.ended) {
    throw new Error(`youtube-availability: the run ended early (${result.ended.reason}): ${result.ended.message}`);
  }
  return result;
}
