/**
 * Drains `notification_outbox` to a Discord webhook.
 *
 * Enqueue happens in applyChannelSnapshot (packages/db/src/ingest.ts) off the
 * same transition set that writes stream_status_history, so this module never
 * polls for state — it only walks rows somebody already decided were worth
 * announcing, renders them, and settles them.
 *
 * DELIVERY SHAPE: a webhook POST, not a gateway bot. The daemon runs on
 * Render's free tier (512MB, 0.1 vCPU, and a 750 instance-hr/mo cap that is
 * per ACCOUNT — a second free service would put the pair at ~1,488 hr/mo and
 * take the poll loop down with it). A webhook is a bare fetch with no
 * persistent socket and no library; discord.js would add ~100MB RSS and a
 * gateway connection for features this has no use for. If slash commands are
 * ever wanted, that is the point to revisit it — not before.
 *
 * COST: ~42 posts/day. The drain's own read is a single indexed query over a
 * partial index whose pending set is single-digit rows, plus one primary-key
 * re-read per pending row under a lock (see claimPending), so the marginal
 * Supabase egress is under 1MB/month. It deliberately uses the shared db()
 * singleton — a second pool would re-run postgres.js's ~380-row pg_type
 * introspection on every reconnect, which is what caused both prior egress
 * incidents on this project.
 *
 * EXACTLY-ONCE-ISH: the (stream_id, kind) unique index bounds how many rows
 * exist, and the per-row lock in claimPending bounds how many PROCESSES can
 * be posting a given row at once — two drains overlap whenever a deploy
 * rotates containers or the poll watchdog restarts the daemon mid-tick.
 * What remains is the inherent window between Discord accepting the POST and
 * the settle committing; a crash inside it re-sends that one row.
 */
import { and, eq, isNull, isNotNull, lt, sql, channel, notificationOutbox, stream } from '@tsukimi/db';
import type { NotificationKind, NotificationOutcome, Platform } from '@tsukimi/db';
import { db, type WorkerDb } from './db';
import { log, sleep } from './log';
import { providerRetryAfterMs } from './retry-after';
import { assertNotificationStore, NotificationStorageError, type NotificationStore, type NotificationDelivery } from './notification-store';

/**
 * How long a pending row stays announceable.
 *
 * This is the "daemon was down" guard, and it is separate from the freshness
 * check at enqueue time (NOTIFY_LIVE_MAX_AGE_MS in ingest.ts) because the two
 * catch different failures. Enqueue-side compares the STREAM's start time and
 * catches backfills; this compares the ROW's age and catches a daemon that
 * was down — Render restarts it ~4x/day, and an outage over a busy evening
 * would otherwise flush twenty stale "is live!" posts the moment it came back.
 */
const NOTIFY_MAX_AGE_MS = parseInt(process.env.NOTIFY_MAX_AGE_MS ?? String(30 * 60_000), 10);

/** Rows considered per drain. Small on purpose — see PACING_MS. */
const DRAIN_LIMIT = parseInt(process.env.NOTIFY_DRAIN_LIMIT ?? '20', 10);

/**
 * Gap between posts. Discord allows 5 requests per 2s per webhook (2.5/s);
 * 500ms sits at half that. At the real rate of ~2.5 posts/hour this never
 * engages — it exists so that a burst (a group event where eight members go
 * live inside a minute) doesn't earn a 429.
 */
const PACING_MS = parseInt(process.env.NOTIFY_PACING_MS ?? '500', 10);

/** Give up after this many attempts and settle the row 'failed'. */
const MAX_ATTEMPTS = 5;
const webhookBlockedUntil = new Map<string, number>();

const REQUEST_TIMEOUT_MS = 5_000;

/** Settled rows are kept this long for debugging, then pruned. */
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;

/**
 * Process-local, so the ~4 daily restarts each cost one extra prune. Cheaper
 * than a worker_job_run row: this is an indexed range delete over a table that
 * holds ~300 rows, and unlike the DAILY_JOBS path it carries no seeding
 * gotcha (an unseeded durable job double-runs on deploy).
 */
let lastPruneAt = 0;

// Per kind, not a single boolean: with only one of the two webhook vars set,
// a global latch let the first unconfigured kind consume the warning and the
// other kind's misconfiguration was never reported.
const warnedNoWebhook = new Set<NotificationKind>();

const KIND_STYLE: Record<NotificationKind, { color: number; verb: string; emoji: string }> = {
  live: { color: 0xff4d4d, verb: 'is live', emoji: '🔴' },
  scheduled: { color: 0x5865f2, verb: 'scheduled a stream', emoji: '📅' },
};

const PLATFORM_LABEL: Record<Platform, string> = {
  youtube: 'YouTube',
  twitch: 'Twitch',
};

export interface PendingNotification {
  id: string;
  kind: NotificationKind;
  attempts: number;
  streamTitle: string;
  platform: Platform;
  platformVideoId: string;
  thumbnailUrl: string | null;
  scheduledStartAt: Date | null;
  channelName: string;
  channelSlug: string;
  channelAvatarUrl: string | null;
  accentColor: string | null;
}

/**
 * Resolve the webhook for a kind. A per-kind override lets live and scheduled
 * announcements land in different Discord channels ("assigned channel"); the
 * bare DISCORD_WEBHOOK_URL is the fallback for both.
 */
export function webhookUrlFor(
  kind: NotificationKind,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const specific =
    kind === 'live' ? env.DISCORD_WEBHOOK_URL_LIVE : env.DISCORD_WEBHOOK_URL_SCHEDULED;
  return specific?.trim() || env.DISCORD_WEBHOOK_URL?.trim() || null;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/**
 * `#rrggbb` → Discord's integer colour, or null for anything else. Channels
 * carry an accent_color for the site's theming and reusing it makes each
 * member's posts recognisable at a glance; a malformed value just falls back
 * to the per-kind default rather than throwing on a notification path.
 */
export function parseAccentColor(value: string | null): number | null {
  if (!value) return null;
  const hex = /^#?([0-9a-f]{6})$/i.exec(value.trim())?.[1];
  if (!hex) return null;
  return parseInt(hex, 16);
}

/**
 * Render one outbox row as a Discord webhook body.
 *
 * Pure and exported: this is the part with the sharp edges (mention
 * injection, Discord's length caps, timestamp formatting) and it should be
 * testable without a database or a network.
 */
export function buildDiscordPayload(
  row: PendingNotification,
  opts: { appUrl?: string } = {},
): Record<string, unknown> {
  const style = KIND_STYLE[row.kind];
  const watchUrl = opts.appUrl
    ? new URL(`/watch/${row.platform}/${row.platformVideoId}`, opts.appUrl).toString()
    : platformUrl(row.platform, row.platformVideoId);

  let content = `${style.emoji} **${truncate(row.channelName, 100)}** ${style.verb}`;
  if (row.kind === 'scheduled' && row.scheduledStartAt) {
    // Discord renders <t:unix:F> in each viewer's own timezone — the audience
    // spans JST/PT/CET, so a preformatted string would be wrong for most of
    // them. :R adds the "in 3 hours" relative form alongside.
    const unix = Math.floor(row.scheduledStartAt.getTime() / 1000);
    content += ` — <t:${unix}:F> (<t:${unix}:R>)`;
  }

  return {
    content: truncate(content, 2000),
    // Stream titles are attacker-controllable in the sense that we ingest them
    // verbatim from YouTube/Twitch. A title containing @everyone must not ping
    // the server, and an empty parse list is the only thing that guarantees
    // that regardless of what lands in the string.
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: truncate(row.streamTitle, 256),
        url: watchUrl,
        color: parseAccentColor(row.accentColor) ?? style.color,
        author: {
          name: truncate(row.channelName, 256),
          ...(row.channelAvatarUrl ? { icon_url: row.channelAvatarUrl } : {}),
          ...(opts.appUrl
            ? { url: new URL(`/channel/${row.channelSlug}`, opts.appUrl).toString() }
            : {}),
        },
        ...(row.thumbnailUrl ? { image: { url: row.thumbnailUrl } } : {}),
        footer: { text: PLATFORM_LABEL[row.platform] },
      },
    ],
  };
}

function platformUrl(platform: Platform, platformVideoId: string): string {
  return platform === 'youtube'
    ? `https://www.youtube.com/watch?v=${platformVideoId}`
    : `https://www.twitch.tv/videos/${platformVideoId}`;
}

async function settle(
  dbi: WorkerDb,
  id: string,
  outcome: NotificationOutcome,
  lastError: string | null,
): Promise<void> {
  await dbi
    .update(notificationOutbox)
    .set({
      settledAt: new Date(),
      outcome,
      lastError,
      attempts: sql`${notificationOutbox.attempts} + 1`,
    })
    .where(sql`${notificationOutbox.id} = ${id}`);
}

async function recordFailedAttempt(dbi: WorkerDb, id: string, message: string): Promise<void> {
  await dbi
    .update(notificationOutbox)
    .set({ attempts: sql`${notificationOutbox.attempts} + 1`, lastError: message })
    .where(sql`${notificationOutbox.id} = ${id}`);
}

/**
 * Lock one pending row for the rest of the enclosing transaction.
 *
 * This is the double-send fix. Two overlapping drains — a deploy rotating
 * containers, the poll watchdog restarting the daemon while the old process
 * is mid-tick — both read the same pending candidates. `FOR UPDATE SKIP
 * LOCKED` lets exactly one of them hold a given row: the other sees it as
 * absent and moves on instead of queueing on the lock and then posting a
 * second copy once the first commits. The `settled_at IS NULL` re-check
 * covers the other ordering, where the first drain has already committed its
 * settle by the time the second reaches the row.
 *
 * Existing columns only, on purpose: the outcome CHECK admits no 'sending'
 * value and `(settled_at IS NULL) = (outcome IS NULL)` forbids a half-settled
 * marker, so a status-column claim would need a migration. A row lock needs
 * none, and it releases itself if the process dies — no lease to expire.
 *
 * Only notification_outbox is locked. The candidate read joins stream and
 * channel; this re-read does not, so a poll-loop UPDATE on the stream never
 * queues behind a Discord POST. The lock is held across that POST, which is
 * bounded by REQUEST_TIMEOUT_MS — well inside the daemon pool's 60s
 * idle-in-transaction deadline.
 *
 * Returns the locked row's attempts (authoritative — the candidate read may
 * be stale by the time we get here), or null when the row is held elsewhere
 * or already settled.
 */
async function claimPending(tx: WorkerDb, id: string): Promise<{ attempts: number } | null> {
  const rows = await tx
    .select({ attempts: notificationOutbox.attempts })
    .from(notificationOutbox)
    .where(and(eq(notificationOutbox.id, id), isNull(notificationOutbox.settledAt)))
    .limit(1)
    .for('update', { skipLocked: true });
  return rows[0] ?? null;
}

interface DrainResult {
  sent: number;
  skipped: number;
  failed: number;
  retryable: number;
}

/** What the per-row step tells the loop: carry on, or end the tick here. */
type DrainStep = 'next' | 'stop';

export type PendingCandidate = PendingNotification & { createdAt: Date; isHidden: boolean };

/**
 * Unlocked candidate read, oldest first. Nothing is posted off this alone —
 * `drainNotifications` re-reads every row under a lock via claimPending. Also
 * used by the `drain-notifications --dry-run` CLI, which renders exactly the
 * rows the daemon would pick up.
 */
export async function selectPendingNotifications(
  limit?: number,
  store?: NotificationStore,
  signal?: AbortSignal,
): Promise<PendingCandidate[]> {
  assertNotificationStore(store);
  if (store) return store.select(limit ?? DRAIN_LIMIT, signal);
  return db()
    .select({
      id: notificationOutbox.id,
      kind: notificationOutbox.kind,
      attempts: notificationOutbox.attempts,
      createdAt: notificationOutbox.createdAt,
      streamTitle: stream.title,
      platform: stream.platform,
      platformVideoId: stream.platformVideoId,
      thumbnailUrl: stream.thumbnailUrl,
      scheduledStartAt: stream.scheduledStartAt,
      isHidden: stream.isHidden,
      channelName: channel.displayName,
      channelSlug: channel.slug,
      channelAvatarUrl: channel.avatarUrl,
      accentColor: channel.accentColor,
    })
    .from(notificationOutbox)
    .innerJoin(stream, sql`${stream.id} = ${notificationOutbox.streamId}`)
    .innerJoin(channel, sql`${channel.id} = ${stream.channelId}`)
    .where(isNull(notificationOutbox.settledAt))
    .orderBy(notificationOutbox.createdAt)
    .limit(limit ?? DRAIN_LIMIT);
}

/**
 * Deliver every pending notification, oldest first.
 *
 * Never throws: this runs on a timer inside the daemon and a Discord outage
 * must not take the poll loop with it. Rows that fail transiently keep their
 * pending state and are retried on the next tick until MAX_ATTEMPTS.
 *
 * Each row is claimed, posted and settled inside its own transaction, so the
 * row lock covers the whole send and a crash loses at most that one row's
 * bookkeeping — not a batch of already-delivered settles. An explicit native
 * store instead owns a short D1 claim, fences settlement, and retains ambiguous
 * writes to expiry. The external POST/settlement crash window still exists.
 */
export async function drainNotifications(
  options: { signal?: AbortSignal; limit?: number; now?: Date; store?: NotificationStore } = {},
): Promise<DrainResult> {
  const result: DrainResult = { sent: 0, skipped: 0, failed: 0, retryable: 0 };
  const store = options.store;
  assertNotificationStore(store);
  if (store && options.signal?.aborted) return result;
  const now = options.now ?? new Date();
  const responseNow = options.now ? () => options.now!.getTime() : Date.now;
  const dbi = store ? undefined : db();

  // Candidate read — unlocked and cheap. Nothing is posted off this alone;
  // every row is re-read under a lock by claimPending first.
  const rows = await selectPendingNotifications(options.limit, store, options.signal);

  if (rows.length === 0) {
    await pruneSettled(now, store);
    return result;
  }

  const appUrl = process.env.PUBLIC_APP_URL?.trim() || undefined;

  for (const row of rows) {
    if (options.signal?.aborted) break;
    const webhook = webhookUrlFor(row.kind);
    if (
      webhook &&
      (webhookBlockedUntil.get(webhook) ?? 0) > now.getTime() &&
      !row.isHidden &&
      now.getTime() - row.createdAt.getTime() <= NOTIFY_MAX_AGE_MS
    )
      continue;

    let step: DrainStep;
    try {
      const ctx = { now, appUrl, result, responseNow };
      step = store
        ? (await store.withClaim(row.id, session => deliverClaimed(row, ctx, session), options.signal)) ?? 'next'
        : await dbi!.transaction((tx) => deliverOne(tx, row, ctx));
    } catch (err) {
      // Stop after an uncertain claim/settlement. PostgreSQL rolls back its
      // transaction; native storage retains uncertain ownership to expiry. A
      // lost acknowledgement can mean the outcome already committed, so do
      // not turn it into another outcome write or another HTTP attempt.
      log.error('discord-notify: drain step failed', err, { outboxId: row.id });
      break;
    }
    if (step === 'stop') break;

    if (PACING_MS > 0) await sleep(PACING_MS, options.signal);
  }

  await pruneSettled(now, store);
  return result;
}

/**
 * Claim, post and settle one candidate row inside `tx`. Returns whether the
 * loop should continue to the next candidate or end the tick (rate limited).
 */
async function deliverOne(
  tx: WorkerDb,
  row: PendingCandidate,
  ctx: { now: Date; appUrl: string | undefined; result: DrainResult; responseNow: () => number },
): Promise<DrainStep> {
  const claimed = await claimPending(tx, row.id);
  if (!claimed) {
    // Held by an overlapping drain, or settled by one since our candidate
    // read. Nothing to count — the other process reports the outcome.
    log.debug('discord-notify: row claimed elsewhere', { outboxId: row.id });
    return 'next';
  }
  return deliverClaimed(row, ctx, {
    attempts: claimed.attempts,
    beforeSend() {},
    settle: (outcome, message) => settle(tx, row.id, outcome, message),
    retry: message => recordFailedAttempt(tx, row.id, message),
  });
}

async function deliverClaimed(
  row: PendingCandidate,
  ctx: { now: Date; appUrl: string | undefined; result: DrainResult; responseNow: () => number },
  session: NotificationDelivery,
): Promise<DrainStep> {
  const { now, appUrl, result } = ctx;
  const attempts = session.attempts;

  // Cheap settles first — neither needs a webhook to be configured, so an
  // unconfigured deployment still drains rather than accumulating forever.
  if (now.getTime() - row.createdAt.getTime() > NOTIFY_MAX_AGE_MS) {
    await session.settle('skipped_stale', null);
    result.skipped += 1;
    return 'next';
  }
  if (row.isHidden) {
    await session.settle('skipped_hidden', null);
    result.skipped += 1;
    return 'next';
  }

  const webhook = webhookUrlFor(row.kind);
  if (!webhook) {
    // Leave the row pending: the operator may be mid-setup, and anything
    // still pending when NOTIFY_MAX_AGE_MS elapses settles as stale above.
    if (!warnedNoWebhook.has(row.kind)) {
      warnedNoWebhook.add(row.kind);
      log.warn('discord-notify: no webhook configured, notifications will age out', {
        expected: 'DISCORD_WEBHOOK_URL',
        kind: row.kind,
      });
    }
    result.retryable += 1;
    return 'next';
  }

  const payload = buildDiscordPayload(
    {
      id: row.id,
      kind: row.kind,
      attempts,
      streamTitle: row.streamTitle,
      platform: row.platform,
      platformVideoId: row.platformVideoId,
      thumbnailUrl: row.thumbnailUrl,
      scheduledStartAt: row.scheduledStartAt,
      channelName: row.channelName,
      channelSlug: row.channelSlug,
      channelAvatarUrl: row.channelAvatarUrl,
      accentColor: row.accentColor,
    },
    { appUrl },
  );

  session.beforeSend(REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (res.status === 429) {
      // Back off for the whole tick rather than the single row — the limit
      // is per webhook, so the next row would just earn another 429.
      const receivedAt = ctx.responseNow();
      const retryAfter = await readRetryAfterMs(res, receivedAt);
      webhookBlockedUntil.set(webhook, receivedAt + retryAfter);
      const message = `rate limited, retry after ${retryAfter}ms`;
      if (attempts + 1 >= MAX_ATTEMPTS) {
        await session.settle('failed', message);
        result.failed += 1;
      } else {
        await session.retry(message);
        result.retryable += 1;
      }
      log.warn('discord-notify: rate limited', { retryAfterMs: retryAfter });
      return 'stop';
    }

    if (!res.ok) {
      const body = truncate(await res.text().catch(() => ''), 300);
      const message = `discord ${res.status}: ${body}`;
      // 4xx other than 429 will never succeed on retry (a deleted webhook,
      // a malformed embed) — settling immediately keeps a dead webhook from
      // burning five attempts per row forever.
      if (res.status >= 400 && res.status < 500) {
        await session.settle('failed', message);
        result.failed += 1;
        log.error('discord-notify: permanent failure', new Error(message), {
          outboxId: row.id,
          kind: row.kind,
        });
        return 'next';
      }
      throw new Error(message);
    }

    await session.settle('sent', null);
    result.sent += 1;
    log.info('discord-notify: sent', {
      kind: row.kind,
      channel: row.channelName,
      platform: row.platform,
      videoId: row.platformVideoId,
    });
  } catch (err) {
    if (err instanceof NotificationStorageError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (attempts + 1 >= MAX_ATTEMPTS) {
      await session.settle('failed', message);
      result.failed += 1;
      log.error('discord-notify: giving up', err instanceof Error ? err : new Error(message), {
        outboxId: row.id,
        attempts: attempts + 1,
      });
    } else {
      await session.retry(message);
      result.retryable += 1;
      log.warn('discord-notify: send failed, will retry', {
        outboxId: row.id,
        attempts: attempts + 1,
        error: message,
      });
    }
  }
  return 'next';
}

/** Bounded retention for settled rows. See PRUNE_AFTER_MS. */
async function pruneSettled(now: Date, store?: NotificationStore): Promise<void> {
  if (now.getTime() - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now.getTime();
  try {
    if (store) {
      await store.prune(new Date(now.getTime() - PRUNE_AFTER_MS));
      return;
    }
    await db()
      .delete(notificationOutbox)
      .where(
        and(
          isNotNull(notificationOutbox.settledAt),
          lt(notificationOutbox.settledAt, new Date(now.getTime() - PRUNE_AFTER_MS)),
        ),
      );
  } catch (err) {
    log.warn('discord-notify: prune failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function readRetryAfterMs(res: Response, now: number): Promise<number> {
  const body: unknown = await res.json().catch(() => null);
  return providerRetryAfterMs(res.headers.get('retry-after'), body, now) ?? 1000;
}
