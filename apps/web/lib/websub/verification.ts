/**
 * Pure decision logic for the WebSub verification GET
 * (apps/web/app/api/websub/youtube/[channelId]/route.ts).
 *
 * The route checks the callback capability before calling this module. The
 * decision still requires a recent local attempt and bounds the reported lease.
 *
 * ── THE RESPONSE CODE IS ASYMMETRIC AND THAT IS NOT AN ACCIDENT ────────────
 *
 * PubSubHubbub 0.4 §5.3 / W3C WebSub §5.3: to decline a verification of intent
 * the subscriber "MUST respond with a 404 'Not Found' response", and §5.1: any
 * failure to confirm "MUST leave the subscription state unchanged". Same code
 * for both modes — but the CONSEQUENCE differs by mode, and only one direction
 * is recoverable:
 *
 *   * 404 on an UNSUBSCRIBE  → the unsubscribe does not happen. We stay
 *     subscribed. This is how a subscriber says "no, keep me".
 *   * 404 on a SUBSCRIBE     → the hub calls Subscription.archive(), which
 *     sets STATE_TO_DELETE, and the cleanup handler then HARD-DELETES the
 *     subscription. There is no retry. Push ingest for that channel is gone
 *     until something notices and resubscribes.
 *
 * So: never answer 404 unless we are certain the mode is `unsubscribe`.
 * Anything unrecognised is echoed instead — see normalizeWebsubMode. Do not
 * "tidy" this into a symmetric default; the asymmetry is load-bearing.
 */
import { WEBSUB_LEASE_SECONDS, WEBSUB_VERIFY_WINDOW_MS } from '@tsukimi/db';

/**
 * `other` deliberately absorbs everything we don't recognise, because the only
 * alternative — 404 — is the one response that can permanently destroy a
 * subscription (see the header). Case and surrounding space are folded so a
 * hub that ever deviates from the spec's lowercase literal still lands in the
 * right bucket; folding can only ever move a value INTO `unsubscribe`, whose
 * outcome (404 → stay subscribed) is the safe one.
 */
type WebsubMode = 'subscribe' | 'unsubscribe' | 'denied' | 'other';

export function normalizeWebsubMode(raw: string | null): WebsubMode {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'subscribe':
      return 'subscribe';
    case 'unsubscribe':
      return 'unsubscribe';
    case 'denied':
      return 'denied';
    default:
      return 'other';
  }
}

type SubscribeVerificationOutcome =
  /** Echo the challenge (never 404 — see header) but write nothing. */
  | { kind: 'acknowledge'; reason: 'unknown-channel' | 'lookup-failed' | 'unsolicited-subscribe' }
  /** Echo the challenge and record the lease. */
  | { kind: 'record'; expiresAt: Date | null };

export type SubscribeVerificationInput = {
  /** Whether channel_platform_link has a youtube row for this channel id. */
  knownChannel: boolean;
  /** True when the lookup threw, so `knownChannel: false` means "we don't know". */
  lookupFailed: boolean;
  /** channel_platform_link.websub_subscribe_attempted_at, or null. */
  subscribeAttemptedAt: Date | null;
  /** Raw `hub.lease_seconds` query param — untrusted. */
  leaseSecondsRaw: string | null;
  /** Injected so the decision is deterministic under test. */
  now: number;
};

/**
 * Only ever called for `mode === 'subscribe'`; the unsubscribe verdict needs no
 * state and is taken by the route before it touches the database.
 */
export function decideSubscribeVerification(
  input: SubscribeVerificationInput,
): SubscribeVerificationOutcome {
  const { knownChannel, lookupFailed, subscribeAttemptedAt, leaseSecondsRaw, now } = input;

  // A failed lookup is reported separately from a genuinely absent row: the
  // two are indistinguishable in `knownChannel` but mean opposite things to
  // whoever reads the logs, and "unknown channel" is the shape someone would
  // reasonably alert on as a probing signal.
  if (lookupFailed) {
    return { kind: 'acknowledge', reason: 'lookup-failed' };
  }
  if (!knownChannel) {
    return { kind: 'acknowledge', reason: 'unknown-channel' };
  }

  // A subscribe verification is only trustworthy as the answer to a POST the
  // renewer just sent, and websub_subscribe_attempted_at is stamped on every
  // one of those attempts. Extending the lease on an unsolicited GET is what
  // let a forged callback park websub_expires_at years out — and because the
  // renewer only re-examines rows expiring within 24h, that row would never
  // have been resubscribed again.
  //
  // Declining is cheap to recover from: expires_at is left untouched, so the
  // renewer keeps treating the row as needing a lease and re-POSTs on its next
  // run. Ingest is unaffected either way — the hub-side subscription is live
  // regardless of what this column says. Note the hub also re-confirms of its
  // own accord before a lease lapses (SubscriptionReconfirmHandler), and those
  // arrive as `subscribe` with no request of ours; they land here, which is
  // why this path must stay a 200 echo rather than a 404.
  if (!subscribeAttemptedAt || now - subscribeAttemptedAt.getTime() > WEBSUB_VERIFY_WINDOW_MS) {
    return { kind: 'acknowledge', reason: 'unsolicited-subscribe' };
  }

  // Trust the hub's lease only up to what we actually asked for. Anything not
  // wholly numeric is treated as absent — parseInt alone would read '86400junk'
  // as 86400, and a lease we can't read cleanly is one we shouldn't act on. A
  // missing/garbage value means "we don't know when this expires" → null, which
  // makes the renewer re-subscribe rather than assume a duration.
  const leaseRaw = (leaseSecondsRaw ?? '').trim();
  const lease = /^\d+$/.test(leaseRaw) ? Number(leaseRaw) : NaN;
  const boundedLease =
    Number.isFinite(lease) && lease > 0 ? Math.min(lease, WEBSUB_LEASE_SECONDS) : null;

  return {
    kind: 'record',
    expiresAt: boundedLease === null ? null : new Date(now + boundedLease * 1000),
  };
}
