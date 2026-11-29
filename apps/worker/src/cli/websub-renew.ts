/**
 * Resubscribe to YouTube WebSub for any channel whose lease is expiring soon
 * or verified a different topic. Runs in the daemon every 30 minutes, or
 * on demand via workflow_dispatch.
 *
 * YouTube's hub is at https://pubsubhubbub.appspot.com/subscribe; the topic
 * is the publisher's legacy /xml/feeds/ URL (ordinary RSS still uses /feeds/).
 * Request five days; renew within eight hours of the actually granted expiry.
 *
 * Two-column verification model (see migration 0005):
 *   * websub_subscribe_attempted_at — set HERE on every POST we send to the
 *     hub. Used as a 1-hour minimum gap between attempts so a row whose
 *     verification never lands doesn't get retried on every invocation (this
 *     is a floor, not a cadence — the daemon runs every 30 minutes), and
 *     as the time window for recording a verified lease. The callback URL
 *     carries a separate proof of the subscription identity.
 *   * websub_expires_at — set ONLY by the callback's GET verification handler
 *     when the hub echoes our challenge back. A non-NULL value means YouTube
 *     has us registered until this timestamp; the optimistic write this file
 *     used to do led to silent drift (the lease lied while the hub had no
 *     record of us, and the cron skipped re-attempts because expires_at
 *     "wasn't expiring soon").
 */
import { db } from '../lib/db';
import { log } from '../lib/log';
import type { WebsubRenewalStore } from '../lib/websub-renewal-store';
import {
  channelPlatformLink, clipChannel, eq, WEBSUB_LEASE_SECONDS,
  WEBSUB_IMPLAUSIBLE_LEASE_MS, WEBSUB_OBSERVED_LEASE_MS,
  youtubeWebsubTopic, withQueryDeadline, WEBSUB_CALLBACK_PROOF_PARAM, websubCallbackProof,
} from '@tsukimi/db';
import {
  renewalCandidates, WEBSUB_PASS_TIMEOUT_MS, WEBSUB_TRANSPORT_FAILURE_LIMIT,
} from '../lib/websub-renewal-policy';

const HUB = 'https://pubsubhubbub.appspot.com/subscribe';
export { youtubeWebsubTopic } from '@tsukimi/db';
export { MAX_WEBSUB_RENEWALS_PER_PASS } from '../lib/websub-renewal-policy';
const HUB_REQUEST_TIMEOUT_MS = 15_000;

type RenewalStatus = {
  state: 'not_run' | 'running' | 'ok' | 'degraded' | 'aborted';
  selected: number; attempted: number; accepted: number; failed: number;
  reason: string | null; completedAt: string | null;
};
let status: RenewalStatus = {
  state: 'not_run', selected: 0, attempted: 0, accepted: 0, failed: 0, reason: null, completedAt: null,
};
/** Database-free health detail. Accepted requests are not verified leases. */
export function websubRenewalStatus(): RenewalStatus { return { ...status }; }

/**
 * How little lease must remain before we resubscribe.
 *
 * This was 24 hours, chosen against an assumed 5-day lease. YouTube does not
 * grant one: measured 2026-08-21, all 241 approved clip channels held a lease
 * of ~22.5 hours despite `WEBSUB_LEASE_SECONDS` asking for five days. A window
 * that is LONGER than the lease itself means every row matches on every run,
 * so the old daily cron was not renewing "the ones expiring soon" — it was
 * resubscribing the entire fleet daily, and only the once-a-day cadence kept
 * that from becoming a POST storm against the hub.
 *
 * Sizing this below the real lease is therefore load-bearing in both
 * directions. Eight hours puts a 24-hour lease's renewal at the two-thirds
 * mark — one renewal per lease, with a third of the lease left as margin — and
 * still fires near the end of a five-day one if the hub ever grants what we
 * ask for. Rows whose verification never lands stay matched and are retried on
 * the shared one-hour floor plus up to ten minutes of stable jitter.
 *
 * The margin only matters because something has to reach the row inside the
 * window: see the renewal interval in cli/serve.ts.
 */
export const RENEW_WINDOW_MS = parseInt(
  process.env.WEBSUB_RENEW_WINDOW_MS ?? String(8 * 60 * 60 * 1000),
  10,
);
/**
 * The subscribe-side timings live in @tsukimi/db because the callback in
 * apps/web has to reason about them too (it cannot import from apps/worker,
 * and a drift between the two is a security regression — see
 * packages/db/src/websub.ts). Re-aliased locally so the call sites below read
 * in this file's own vocabulary.
 */
export const OBSERVED_LEASE_MS = WEBSUB_OBSERVED_LEASE_MS;
const LEASE_SECONDS = WEBSUB_LEASE_SECONDS;
const IMPLAUSIBLE_LEASE_MS = WEBSUB_IMPLAUSIBLE_LEASE_MS;

export async function runWebsubRenew({ signal: parent, store: suppliedStore }: { signal: AbortSignal; store?: WebsubRenewalStore }) {
  const callbackBase = process.env.PUBLIC_APP_URL;
  const secret = process.env.WEBSUB_SECRET;
  if (!callbackBase) throw new Error('PUBLIC_APP_URL is not set');
  if (!secret) throw new Error('WEBSUB_SECRET is not set');

  const callbackHost = new URL(callbackBase).host;
  const pass: RenewalStatus = { state: 'running', selected: 0, attempted: 0, accepted: 0, failed: 0, reason: null, completedAt: null };
  status = pass;
  try {
    await withQueryDeadline(WEBSUB_PASS_TIMEOUT_MS, async (signal) => {
      let store = suppliedStore;
      if (!store) {
        const dbi = db();
        store = {
          select: (options) => dbi.execute<{ kind: 'youtube' | 'clips'; id: string; platformChannelId: string }>(
            renewalCandidates(options.now, options.renewWindowMs, options.implausibleMs),
          ),
          claim: async (row) => {
            const table = row.kind === 'youtube' ? channelPlatformLink : clipChannel;
            await dbi.update(table).set({ websubSubscribeAttemptedAt: new Date() }).where(eq(table.id, row.id));
            return true;
          },
        };
      }
      const selection = { now: new Date(), renewWindowMs: RENEW_WINDOW_MS, implausibleMs: IMPLAUSIBLE_LEASE_MS };
      const rows = await store.select(selection, signal);
      pass.selected = rows.length;
      let consecutiveFailures = 0;
      for (const row of rows) {
        signal.throwIfAborted();
        // Stamp before POST: the verification callback may arrive immediately.
        // A native claim can decline after another pass or an identity change.
        if (!await store.claim(row, selection, signal)) continue;
        signal.throwIfAborted();
        const started = Date.now();
        const topic = youtubeWebsubTopic(row.platformChannelId);
        const callback = new URL(`${callbackBase.replace(/\/+$/, '')}/api/websub/${row.kind}/${encodeURIComponent(row.platformChannelId)}`);
        callback.searchParams.set(WEBSUB_CALLBACK_PROOF_PARAM, websubCallbackProof(secret, callback.origin, row.kind, topic));
        const body = new URLSearchParams({
          'hub.mode': 'subscribe', 'hub.topic': topic, 'hub.callback': callback.href,
          'hub.lease_seconds': String(LEASE_SECONDS), 'hub.secret': secret, 'hub.verify': 'async',
        });
        pass.attempted += 1;
        let transientFailure = false;
        try {
          const response = await fetch(HUB, {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
            signal: AbortSignal.any([signal, AbortSignal.timeout(HUB_REQUEST_TIMEOUT_MS)]),
          });
          const accepted = response.status === 202 || response.status === 204;
          // We need only the status; never buffer an unbounded hub error body.
          await response.body?.cancel().catch(() => undefined);
          if (accepted) pass.accepted += 1;
          else {
            pass.failed += 1;
            transientFailure = response.status === 429 || response.status >= 500;
          }
          log.info('websub-renew: hub response', {
            kind: row.kind, id: row.platformChannelId, callbackHost, topic,
            status: response.status, accepted, elapsedMs: Date.now() - started,
          });
        } catch (err) {
          signal.throwIfAborted();
          transientFailure = true;
          pass.failed += 1;
          log.warn('websub-renew: hub request failed', {
            kind: row.kind, id: row.platformChannelId, callbackHost, topic,
            elapsedMs: Date.now() - started, error: String(err),
            cause: err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined,
          });
        }
        consecutiveFailures = transientFailure ? consecutiveFailures + 1 : 0;
        if (consecutiveFailures >= WEBSUB_TRANSPORT_FAILURE_LIMIT) {
          pass.reason = 'hub_circuit_open';
          break;
        }
      }
      pass.state = pass.failed || pass.reason ? 'degraded' : 'ok';
    }, { signal: parent });
  } catch (error) {
    pass.state = parent.aborted ? 'aborted' : 'degraded';
    pass.reason = parent.aborted ? 'shutdown' : error instanceof Error ? error.name : 'renewal_failed';
    if (!parent.aborted) log.error('websub-renew: pass failed', error);
  } finally {
    pass.completedAt = new Date().toISOString();
    log.info('websub-renew: done', { ...pass, callbackHost });
  }
  return { ...pass };
}
