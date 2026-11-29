/**
 * WebSub callback for 切り抜き (clip) channels.
 *
 * Separate route from the talent callback because the two do fundamentally
 * different work on POST. The talent handler fetches a channel snapshot
 * inline (`fetchChannelSnapshot` → `applyChannelSnapshot`), which is exactly
 * wrong for a clipper: `mapVideo` drops anything without
 * `liveStreamingDetails`, and a clip is a plain VOD, so every notification
 * would resolve to zero streams.
 *
 * ── This handler is an INBOX, deliberately ────────────────────────────────
 *
 * It writes an unprocessed `websub_event` row and returns 204. It does NOT
 * parse the licence, call YouTube, or touch `clip_video`.
 *
 * The reason is a hard constraint, not laziness: the licence parser and the
 * attribution logic live in `apps/worker`, and `apps/web` must not import
 * from it (the same rule that put the WebSub timings in `@tsukimi/db` —
 * see packages/db/src/websub.ts). The alternatives were to move the whole
 * clip ingest pipeline into a shared package, or to duplicate it here. Both
 * are worse than a 30-second drain: duplication of the correctness core is
 * how the two copies drift, and the latency difference between "inline" and
 * "picked up within 30s" is invisible to a user looking at a clip feed.
 *
 * The worker drains this every 30 seconds (`serve.ts` → `drainClipPushes`),
 * and re-reads the channel's RSS feed to do the actual ingest — which costs
 * zero quota, so a push storm cannot burn units either.
 *
 * `websub_event`'s `unique(platform, platform_video_id)` gives free dedupe:
 * YouTube re-pushes the same video on every description edit, and a repeat
 * insert is a no-op rather than a duplicate ingest.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { isYoutubeWebsubTopic, recordVerifiedWebsubTopic } from '@tsukimi/db';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getDb, clipChannel, websubEvent, eq, and } from '@tsukimi/db';
import {
  decideSubscribeVerification,
  normalizeWebsubMode,
} from '@/lib/websub/verification';

export const runtime = 'nodejs'; // node:crypto

export async function GET(request: NextRequest, ctx: { params: Promise<{ channelId: string }> }) {
  const { channelId } = await ctx.params;
  const url = new URL(request.url);
  const mode = normalizeWebsubMode(url.searchParams.get('hub.mode'));
  const challenge = url.searchParams.get('hub.challenge');
  const topic = url.searchParams.get('hub.topic');

  // `denied` carries no challenge (§5.2) — log it rather than 400, so we find
  // out when the hub refuses us.
  if (mode === 'denied') {
    console.warn('websub/clips: hub denied subscription', {
      channelId,
      reason: url.searchParams.get('hub.reason'),
    });
    return new NextResponse('OK', { status: 200 });
  }

  if (!challenge || !topic) {
    return new NextResponse('Missing hub parameters', { status: 400 });
  }
  if (!isYoutubeWebsubTopic(topic, channelId)) {
    return new NextResponse('Topic/channel mismatch', { status: 400 });
  }

  // 404 ONLY for unsubscribe, and before any DB work. The asymmetry is
  // load-bearing — a 404 on the subscribe leg makes the hub hard-delete the
  // subscription. See lib/websub/verification.ts.
  if (mode === 'unsubscribe') {
    console.warn('websub/clips: rejecting unsolicited unsubscribe verification', { channelId });
    return new NextResponse('Not Found', { status: 404 });
  }

  if (mode !== 'subscribe') {
    console.warn('websub/clips: echoing challenge for unrecognised mode', { channelId });
    return new NextResponse(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }

  let knownChannel = false;
  let lookupFailed = false;
  let subscribeAttemptedAt: Date | null = null;
  let rowId: string | null = null;
  try {
    const db = getDb();
    const rows = await db
      .select({
        id: clipChannel.id,
        attemptedAt: clipChannel.websubSubscribeAttemptedAt,
      })
      .from(clipChannel)
      .where(
        and(
          eq(clipChannel.platform, 'youtube'),
          eq(clipChannel.platformChannelId, channelId),
          eq(clipChannel.reviewStatus, 'approved'),
        ),
      )
      .limit(1);
    knownChannel = rows.length > 0;
    rowId = rows[0]?.id ?? null;
    subscribeAttemptedAt = rows[0]?.attemptedAt ?? null;
  } catch (err) {
    lookupFailed = true;
    console.error('websub/clips: channel lookup failed', { channelId, err });
  }

  const verdict = decideSubscribeVerification({
    knownChannel,
    lookupFailed,
    subscribeAttemptedAt,
    leaseSecondsRaw: url.searchParams.get('hub.lease_seconds'),
    now: Date.now(),
  });

  if (verdict.kind === 'record' && rowId) {
    try {
      await getDb().transaction(async tx => {
        await tx.update(clipChannel)
          .set({ websubExpiresAt: verdict.expiresAt })
          .where(eq(clipChannel.id, rowId));
        await recordVerifiedWebsubTopic(tx, 'clips', channelId, topic);
      });
    } catch (err) {
      // Must still echo — failing verification would drop the subscription.
      console.error('websub/clips: failed to record lease', { channelId, err });
    }
  } else if (verdict.kind === 'acknowledge') {
    console.warn('websub/clips: acknowledging without recording', {
      channelId,
      reason: verdict.reason,
    });
  }

  return new NextResponse(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
}

export async function POST(request: NextRequest, ctx: { params: Promise<{ channelId: string }> }) {
  const { channelId } = await ctx.params;
  const secret = process.env.WEBSUB_SECRET;
  const bodyText = await request.text();

  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      console.error('websub/clips: refusing POST — WEBSUB_SECRET not configured', { channelId });
      return new NextResponse('Server misconfigured', { status: 500 });
    }
    return new NextResponse('Signature required', { status: 401 });
  }

  const sigHeader = request.headers.get('x-hub-signature') ?? '';
  const m = /^sha1=([a-f0-9]+)$/i.exec(sigHeader);
  if (!m) return new NextResponse('Missing signature', { status: 400 });
  const expected = createHmac('sha1', secret).update(bodyText).digest('hex');
  const got = m[1]!;
  if (
    expected.length !== got.length ||
    !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(got, 'hex'))
  ) {
    return new NextResponse('Bad signature', { status: 403 });
  }

  const videoId = /<yt:videoId>([^<]+)<\/yt:videoId>/.exec(bodyText)?.[1];
  const publishedRaw = /<published>([^<]+)<\/published>/.exec(bodyText)?.[1];
  if (!videoId) {
    // A deletion notification carries <at:deleted-entry> and no videoId.
    // Nothing to enqueue; the daily licence recheck handles removals.
    return new NextResponse(null, { status: 204 });
  }
  // One shared WEBSUB_SECRET signs every subscription, so a validly signed
  // body for channel A replayed at /clips/B would otherwise be enqueued under
  // B. Mirror the talent inbox's channel cross-check.
  const feedChannelId = /<yt:channelId>([^<]+)<\/yt:channelId>/.exec(bodyText)?.[1];
  if (feedChannelId && feedChannelId !== channelId) {
    return new NextResponse('Channel mismatch', { status: 400 });
  }

  try {
    await getDb()
      .insert(websubEvent)
      .values({
        platform: 'youtube',
        platformChannelId: channelId,
        platformVideoId: videoId,
        publishedAt: publishedRaw ? new Date(publishedRaw) : null,
        // NULL = unprocessed. The worker's drain claims it.
        processedAt: null,
      })
      .onConflictDoNothing();
  } catch (err) {
    console.error('websub/clips: failed to enqueue', { channelId, videoId, err });
    // 5xx makes the hub retry, which is what we want for a transient DB error.
    return new NextResponse('Enqueue failed', { status: 503 });
  }

  return new NextResponse(null, { status: 204 });
}
