/**
 * Durable daily scheduling for daemon-hosted jobs.
 *
 * Why this exists rather than `setInterval(24h)`:
 *
 * The Render free-tier container restarts far too often to carry a 24-hour
 * timer in process memory. Measured 2026-08-01 over the preceding 3.5 days:
 * 14 `serve: starting poll loop` events, mean uptime 5.7h, median ~3.5h,
 * shortest gap 11 minutes. A 30-minute `setInterval` (the clip sweep) rides
 * that out fine — worst case one delayed cycle — but a 24-hour one would
 * essentially never reach its first firing.
 *
 * So the schedule lives in the selected database. The daemon wakes on a short
 * interval,
 * computes the most recent slot boundary for each job, and claims it with a
 * conditional UPSERT. Claiming is atomic, so a deploy rotation that briefly
 * runs two containers cannot double-execute a quota-consuming job.
 *
 * Crash recovery: a row left at `last_status='running'` means the container
 * died mid-job. Once it is `retryAfterMs` stale the next tick reclaims it
 * instead of waiting for tomorrow's slot. Retries are inherently bounded —
 * both jobs wired to this bail immediately when the shared YouTube quota
 * throttle is anything but 'normal', so a crash loop costs almost nothing.
 * A run that finishes as 'failed' is NOT retried; it logged its error and
 * waits for the next slot, which keeps a genuinely broken job from burning
 * quota on repeat all day.
 */
import * as Sentry from '@sentry/node';

import { sql } from '@tsukimi/db';
import { db } from './db';
import { log } from './log';
import { sentryEnabled } from './sentry';

/** How stale a 'running' row must be before we treat it as a dead container. */
const DEFAULT_RETRY_AFTER_MS = 90 * 60_000;

export interface DailyJobSpec {
  /** Stable key — this is the `worker_job_run.job_name` primary key. */
  name: string;
  /** Existing UTC wall-clock slot, retained when selecting another database. */
  atUtc: { hour: number; minute: number };
  run: (opts: { signal: AbortSignal }) => Promise<unknown>;
  retryAfterMs?: number;
}

/** Explicit native dependency; omitting it preserves the PostgreSQL entrypoint. */
export interface DailyJobStore {
  readonly storage: 'd1';
  claim(job: DailyJobSpec, slot: Date, signal: AbortSignal): Promise<string | null>;
  finish(
    name: string,
    slot: Date,
    claimedAt: string,
    status: 'ok' | 'failed',
    error: unknown,
    signal: AbortSignal,
  ): Promise<boolean>;
}

/**
 * The most recent slot boundary at or before `now`.
 *
 * Comparing a claim against the slot (rather than "has it run in the last
 * 24h") keeps a job pinned to its intended time of day. If a restart storm
 * delays Monday's run to 11:00, Tuesday still fires at 08:30 rather than
 * drifting a little later every day.
 */
export function mostRecentSlot(now: Date, atUtc: { hour: number; minute: number }): Date {
  const slot = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      atUtc.hour,
      atUtc.minute,
      0,
      0,
    ),
  );
  if (slot.getTime() > now.getTime()) slot.setUTCDate(slot.getUTCDate() - 1);
  return slot;
}

/**
 * Try to take ownership of `job`'s current slot.
 *
 * Returns the exact claim timestamp only for the caller that won the row.
 * The WHERE clause on DO UPDATE makes this safe: PostgreSQL evaluates it
 * against the existing row while holding the lock from the conflicting insert,
 * so a loser sees the winner's `last_started_at` and returns no row.
 */
async function claimSlot(job: DailyJobSpec, slot: Date): Promise<string | null> {
  const retryAfterMs = job.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS;
  const rows = await db().execute<{ claimed_at: string }>(sql`
    INSERT INTO worker_job_run
      (job_name, slot_at, last_started_at, last_status, last_error, updated_at)
    VALUES
      (${job.name}, ${slot.toISOString()}::timestamptz, now(), 'running', NULL, now())
    ON CONFLICT (job_name) DO UPDATE SET
      slot_at         = EXCLUDED.slot_at,
      last_started_at = now(),
      last_status     = 'running',
      last_error      = NULL,
      updated_at      = now()
    WHERE worker_job_run.slot_at < EXCLUDED.slot_at
       OR (worker_job_run.slot_at = EXCLUDED.slot_at
           AND worker_job_run.last_status = 'running'
           AND worker_job_run.last_started_at
               < now() - make_interval(secs => ${Math.round(retryAfterMs / 1000)}))
    RETURNING last_started_at::text AS claimed_at
  `);
  // Preserve Postgres microseconds. Converting through Date would truncate the
  // token and can make a legitimate completion fail its ownership comparison.
  return rows[0]?.claimed_at ?? null;
}

async function finishSlot(
  name: string,
  slot: Date,
  claimedAt: string,
  status: 'ok' | 'failed',
  error?: unknown,
): Promise<boolean> {
  const message =
    error == null ? null : error instanceof Error ? error.message : String(error);
  const rows = await db().execute(sql`
    UPDATE worker_job_run
       SET last_status      = ${status},
           last_finished_at = now(),
           last_error       = ${message},
           updated_at       = now()
     WHERE job_name = ${name}
       AND slot_at = ${slot.toISOString()}::timestamptz
       AND last_started_at = ${claimedAt}::timestamptz
       AND last_status = 'running'
     RETURNING job_name
  `);
  return rows.length > 0;
}

/**
 * Evaluate one job against the current time and run it if its slot is unclaimed.
 *
 * Never throws: a scheduling failure must not take down the daemon, and the DB
 * being briefly unreachable should just mean we retry on the next tick.
 */
/**
 * Optionally wrap a run in a Sentry cron monitor.
 *
 * This detects the failure mode error reporting structurally cannot: SILENCE.
 * If the container never comes up at its slot, or the daily sweep stops being
 * reached, nothing throws — the job simply never happens, which is exactly how
 * `refresh-channel-playlists` sat unscheduled without anyone noticing. A cron
 * monitor alerts on the absence of a check-in.
 *
 * Sentry's free plan includes exactly ONE cron monitor, so this is opt-in per
 * job via SENTRY_CRON_MONITOR_JOB rather than applied to all of them. Unset (or
 * `poll-loop`), the poll-loop heartbeat is the emitter instead (see
 * poll-heartbeat.ts); naming a daily job here makes that job the emitter and
 * turns the heartbeat off. That chooses the emitter only: the previous monitor
 * keeps Sentry's slot until it is deactivated or deleted there (handoff in
 * docs/runbook-render.md).
 */
function runWithOptionalMonitor(job: DailyJobSpec, signal: AbortSignal): Promise<unknown> {
  const monitored = process.env.SENTRY_CRON_MONITOR_JOB?.trim();
  if (!sentryEnabled || monitored !== job.name) {
    return job.run({ signal });
  }

  return Sentry.withMonitor(job.name, () => job.run({ signal }), {
    schedule: {
      type: 'crontab',
      value: `${job.atUtc.minute} ${job.atUtc.hour} * * *`,
    },
    // The daemon claims a slot on a tick, not at the instant the slot opens,
    // and restarts routinely delay that. A tight margin here would alert on
    // normal operation, which is the fastest way to make an alert ignored.
    checkinMargin: 60,
    // Generous: a roster walk is throttled against the shared YouTube quota
    // and can legitimately run long. This bounds a genuine wedge, nothing more.
    maxRuntime: 120,
    timezone: 'UTC',
  });
}

export async function tickDailyJob(
  job: DailyJobSpec,
  signal: AbortSignal,
  storage?: DailyJobStore,
): Promise<void> {
  if (signal.aborted) return;
  const slot = mostRecentSlot(new Date(), job.atUtc);

  let claimedAt: string | null = null;
  try {
    if (storage !== undefined &&
        (!storage || storage.storage !== 'd1' ||
         typeof storage.claim !== 'function' || typeof storage.finish !== 'function')) {
      throw new Error('A complete native daily-job store is required');
    }
    claimedAt = storage
      ? await storage.claim(job, slot, signal)
      : await claimSlot(job, slot);
  } catch (err) {
    log.error('durable-schedule: claim failed', err, { job: job.name });
    return;
  }
  if (!claimedAt || signal.aborted) return;

  log.info('durable-schedule: running', { job: job.name, slot: slot.toISOString() });
  const startedMs = performance.now();
  let status: 'ok' | 'failed' = 'ok';
  let failure: unknown;
  try {
    await runWithOptionalMonitor(job, signal);
  } catch (err) {
    status = 'failed';
    failure = err;
  }

  // A canceled roster walk can return normally. Leave it running so the next
  // daemon can reclaim it after the existing stale-running interval.
  if (signal.aborted) {
    log.warn('durable-schedule: aborted mid-run, leaving slot reclaimable', {
      job: job.name,
      durationMs: Math.round(performance.now() - startedMs),
    });
    return;
  }
  if (status === 'failed') log.error('durable-schedule: job failed', failure, { job: job.name });

  try {
    const owned = storage
      ? await storage.finish(job.name, slot, claimedAt, status, failure, signal)
      : await finishSlot(job.name, slot, claimedAt, status, failure);
    if (!owned) {
      log.warn('durable-schedule: completion ignored; claim superseded', { job: job.name });
      return;
    }
    if (status === 'ok') {
      log.info('durable-schedule: finished', {
        job: job.name,
        durationMs: Math.round(performance.now() - startedMs),
      });
    }
  } catch (err) {
    // A transport error does not establish whether completion committed.
    // Submit exactly one outcome; never turn a lost success receipt into a
    // second failure write. A genuinely uncommitted row remains reclaimable.
    log.error('durable-schedule: could not record completion', err, { job: job.name });
  }
}
