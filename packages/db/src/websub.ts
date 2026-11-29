import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * WebSub subscription timing — single source of truth.
 *
 * The subscribe leg and the verification leg live in different deployables:
 * apps/worker/src/cli/websub-renew.ts POSTs to the hub, and
 * apps/web/app/api/websub/youtube/[channelId]/route.ts answers the hub's
 * verification GET. A capability in the callback URL proves knowledge of the
 * URL issued to the hub. The attempt window separately binds the verification
 * to recent renewal activity.
 *
 * Both constants were previously hand-copied into the two files with
 * cross-referencing comments, because apps/web must not import from
 * apps/worker. @tsukimi/db is the one module both already depend on, so the
 * numbers live here instead: a drift between them is a security regression,
 * not a style problem.
 *
 * Shared protocol constants; database recording lives in websub-subscription.ts.
 */

/**
 * Lease duration the renewer requests, and the hard ceiling the callback
 * clamps the hub's echoed `hub.lease_seconds` to.
 *
 * `hub.lease_seconds` arrives on an unauthenticated GET, so it is a hint and
 * never the source of truth. Without the clamp a single forged callback could
 * park `websub_expires_at` a decade out, and because the renewer only
 * re-examines rows inside its renew window — and deliberately never writes the
 * column itself — that row would never be resubscribed again. Push ingest for
 * the channel would die silently at the hub's real (much shorter) lease and
 * degrade to the 300s idle poll.
 *
 * This is what we ASK for. See WEBSUB_OBSERVED_LEASE_MS for what we get.
 */
export const WEBSUB_LEASE_SECONDS = 5 * 24 * 60 * 60; // 5 days

// This is a publisher topic, not the ordinary RSS fetch URL. September 14 hub
// diagnostics showed pings only on /xml/feeds/; /feeds/ leases verified without
// ever receiving content. Keep the feed reader on /feeds/videos.xml.
export const YOUTUBE_WEBSUB_TOPIC_PREFIX =
  'https://www.youtube.com/xml/feeds/videos.xml?channel_id=';
export function youtubeWebsubTopic(channelId: string): string {
  return `${YOUTUBE_WEBSUB_TOPIC_PREFIX}${encodeURIComponent(channelId)}`;
}

/** Accept late verifications of the old topic, recording what actually verified. */
export function isYoutubeWebsubTopic(topic: string, channelId: string): boolean {
  return topic === youtubeWebsubTopic(channelId)
    || topic === `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
}

export const WEBSUB_CALLBACK_PROOF_PARAM = 'verify';
type WebsubCallbackKind = 'youtube' | 'clips';

/** Stable for the same callback and topic so routine renewals reuse the subscription. */
export function websubCallbackProof(secret: string, origin: string, kind: WebsubCallbackKind, topic: string): string {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['websub-callback-v1', origin, kind, topic]))
    .digest('hex');
}

export function hasWebsubCallbackProof(url: URL, kind: WebsubCallbackKind, topic: string, secret?: string): boolean {
  const proofs = url.searchParams.getAll(WEBSUB_CALLBACK_PROOF_PARAM);
  const [proof] = proofs;
  if (!secret || proofs.length !== 1 || !proof || !/^[a-f0-9]{64}$/.test(proof)) return false;
  const expected = websubCallbackProof(secret, url.origin, kind, topic);
  return timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(expected, 'hex'));
}

/**
 * What the hub actually grants, as measured — NOT a request or a ceiling.
 *
 * On 2026-08-21 every one of the 241 approved clip channels held a lease
 * expiring ~22.5 hours out, despite each subscribe asking for the five days
 * above. YouTube caps at roughly a day and ignores the rest.
 *
 * It is recorded here because the renewer's window has to sit BELOW it. A
 * window wider than the granted lease matches every row on every run, which
 * turns "renew what is expiring" into "resubscribe the whole fleet", and hides
 * the fact that each lease is then getting exactly one renewal attempt in its
 * life. That is the bug this constant exists to keep from returning; see
 * RENEW_WINDOW_MS in apps/worker/src/cli/websub-renew.ts.
 *
 * Deliberately conservative — if the hub's real cap drifts down, the assertion
 * that guards the window should fail while there is still margin, not after.
 */
export const WEBSUB_OBSERVED_LEASE_MS = 22 * 60 * 60 * 1000; // ~22.5h, rounded down

/**
 * Two roles, deliberately the same number:
 *
 *   * renewer — minimum gap between re-POSTs for a row whose verification
 *     never landed, so a permanently failing channel is retried hourly rather
 *     than on every cron run.
 *   * callback — how recently the renewer must have stamped
 *     `websub_subscribe_attempted_at` for a subscribe verification to be
 *     believed. Because the renewer re-stamps at most this far apart while a
 *     row still needs a lease, every verification answering a request of
 *     *ours* necessarily lands inside the window; anything else is
 *     unsolicited and is echoed back but not recorded.
 *
 * They must be equal: a callback window shorter than the renewer's backoff
 * would reject legitimate verifications, and a longer one would widen the
 * forgery window for no benefit.
 */
export const WEBSUB_VERIFY_WINDOW_MS = 60 * 60 * 1000; // 1 hour

/**
 * Any `websub_expires_at` beyond "now + the longest lease we ever request"
 * cannot have arrived honestly, so the renewer treats it as poisoned and
 * resubscribes. This heals rows written before the callback clamped
 * `hub.lease_seconds`: without it a far-future value would sit outside the
 * 24h renew window forever and the channel would never be resubscribed again.
 * The one-hour slack absorbs the gap between the hub minting the lease and
 * our callback recording it.
 */
export const WEBSUB_IMPLAUSIBLE_LEASE_MS =
  WEBSUB_LEASE_SECONDS * 1000 + WEBSUB_VERIFY_WINDOW_MS;
