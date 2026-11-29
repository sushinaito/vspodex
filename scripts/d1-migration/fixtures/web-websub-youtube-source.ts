/**
 * YouTube WebSub callback. Two roles:
 *
 * 1. GET — subscription verification challenge from the hub. For a subscribe
 *    we must echo the `hub.challenge` query parameter back as plain text with
 *    200 OK within ~10 seconds, otherwise the hub considers the subscription
 *    failed and drops it.
 *
 *    This leg carries no signature, so nothing in the query string is trusted:
 *    whether we believe a verification at all is decided by
 *    decideSubscribeVerification (lib/websub/verification.ts) from state we
 *    wrote when we made the request. A lease is recorded only when the renewer
 *    asked for one recently, and only up to the duration we asked for.
 *
 *    An unsubscribe is answered 404 — we never request one, so any unsubscribe
 *    verification is someone else trying to switch off our push ingest, and a
 *    404 makes the hub keep the subscription. Every OTHER mode is echoed, never
 *    404'd: the hub hard-deletes a subscription whose *subscribe* verification
 *    404s, so the asymmetry is load-bearing. See lib/websub/verification.ts.
 *
 *    A `denied` notification (§5.2) carries no challenge and is logged rather
 *    than 400'd, so we find out when the hub refuses us.
 *    See packages/db/src/websub.ts for the shared timings.
 *
 * 2. POST — notification that a channel has uploaded or updated a video.
 *    Atom XML body. We:
 *      a) verify HMAC signature
 *      b) parse the videoId/channelId
 *      c) upsert an audit row in websub_event (de-duped on platform+videoId)
 *      d) call YouTube directly to fetch a fresh channel snapshot and apply
 *         it to the DB IN-HANDLER (no async queue).
 *
 *    The inline snapshot fetch is cheap (3 YouTube API units) and brings the
 *    "new upload visible in the UI" latency from ~15 minutes (worker cron
 *    cadence) down to ~5 seconds (the time it takes to make the API calls).
 *    All YouTube traffic is recorded in youtube_quota_usage so /admin/quota
 *    sees this as part of today's spend.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { isYoutubeWebsubTopic, recordVerifiedWebsubTopic } from '@tsukimi/db';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { revalidateTag } from 'next/cache';
import { invalidatePublicReads } from '@/lib/cache/public-read-cache';
import {
  getDb,
  websubEvent,
  channelPlatformLink,
  applyChannelSnapshot,
  pickPollIntervalSeconds,
  findChannelByPlatformId,
  eq,
  and,
} from '@tsukimi/db';
import {
  youtubeAdapter,
  PlatformError,
} from '@tsukimi/platform';
import { ensureYouTubeQuotaTracking } from '@/lib/youtube/quota';
import { decideSubscribeVerification, normalizeWebsubMode } from '@/lib/websub/verification';

export const runtime = 'nodejs'; // we need node:crypto + the YouTube adapter

export async function GET(request: NextRequest, ctx: { params: Promise<{ channelId: string }> }) {
  const { channelId } = await ctx.params;
  const url = new URL(request.url);
  const mode = normalizeWebsubMode(url.searchParams.get('hub.mode'));
  const challenge = url.searchParams.get('hub.challenge');
  const topic = url.searchParams.get('hub.topic');
  const leaseSecondsRaw = url.searchParams.get('hub.lease_seconds');

  // A denial (§5.2) is the hub telling us it refused or dropped a subscription.
  // It carries hub.reason and NO hub.challenge, so it would otherwise fall into
  // the missing-parameter 400 below and vanish unlogged — the one case where we
  // most want to know the hub said no. Nothing to echo, nothing to record.
  if (mode === 'denied') {
    console.warn('websub: hub denied subscription', {
      channelId,
      topic,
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

  // Answered before any DB work: the verdict needs no state, and the hub retries
  // a failed verification (4 more times, exponential backoff), so every forged
  // unsubscribe would otherwise cost us five Supabase reads instead of zero.
  //
  // 404 fails the verification, which for an unsubscribe means the hub KEEPS the
  // subscription (§5.3). No DB write either, so a flood cannot amplify into
  // UPDATEs. See lib/websub/verification.ts for why 404 is only ever safe here
  // and never on the subscribe leg.
  if (mode === 'unsubscribe') {
    console.warn('websub: rejecting unsolicited unsubscribe verification', { channelId });
    return new NextResponse('Not Found', { status: 404 });
  }

  // Unrecognised mode: echo, never 404 — a 404 the hub reads as a failed
  // *subscribe* verification makes it hard-delete the subscription outright.
  if (mode !== 'subscribe') {
    console.warn('websub: echoing challenge for unrecognised mode', {
      channelId,
      mode: url.searchParams.get('hub.mode'),
    });
    return new NextResponse(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }

  // Whether we may BELIEVE this subscribe verification is decided from what WE
  // recorded when WE asked, never from the query string. A failed lookup
  // degrades to "we don't know", which yields acknowledge-without-writing —
  // echoing is what keeps the subscription alive, so a DB outage costs us
  // bookkeeping, never ingest.
  let link: { id: string; subscribeAttemptedAt: Date | null } | null = null;
  let lookupFailed = false;
  try {
    const [row] = await getDb()
      .select({
        id: channelPlatformLink.id,
        subscribeAttemptedAt: channelPlatformLink.websubSubscribeAttemptedAt,
      })
      .from(channelPlatformLink)
      .where(
        and(
          eq(channelPlatformLink.platform, 'youtube'),
          eq(channelPlatformLink.platformChannelId, channelId),
        ),
      )
      .limit(1);
    link = row ?? null;
  } catch (err) {
    lookupFailed = true;
    console.error('websub: verification lookup failed', { channelId, mode, err });
  }

  const outcome = decideSubscribeVerification({
    knownChannel: link !== null,
    lookupFailed,
    subscribeAttemptedAt: link?.subscribeAttemptedAt ?? null,
    leaseSecondsRaw,
    now: Date.now(),
  });

  if (outcome.kind === 'record' && link) {
    // Bookkeeping only: channel_platform_link.websub_expires_at is our view of
    // what the hub actually has us registered for. Best-effort — we MUST still
    // echo the challenge even if this write fails, otherwise the hub thinks
    // verification failed and drops the subscription. This is the half of the
    // two-column protocol the renewer doesn't write; see migration 0005.
    try {
      await getDb().transaction(async tx => {
        await tx.update(channelPlatformLink)
          .set({ websubExpiresAt: outcome.expiresAt })
          .where(eq(channelPlatformLink.id, link.id));
        await recordVerifiedWebsubTopic(tx, 'youtube', channelId, topic);
      });
    } catch (err) {
      console.error('websub: failed to record verification', { channelId, mode, err });
    }
  } else if (outcome.kind === 'acknowledge') {
    // Echoed but not recorded. Declining is silent to the hub by design, and
    // cheap to recover from: expires_at is left untouched, so the renewer keeps
    // treating the row as needing a lease and re-POSTs on its next run.
    console.warn('websub: acknowledging verification without recording it', {
      channelId,
      mode,
      reason: outcome.reason,
    });
  }

  return new NextResponse(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
}

export async function POST(request: NextRequest, ctx: { params: Promise<{ channelId: string }> }) {
  ensureYouTubeQuotaTracking();

  const { channelId } = await ctx.params;
  const secret = process.env.WEBSUB_SECRET;
  const bodyText = await request.text();

  // Always require the secret in production. The hub will only send
  // `x-hub-signature` when the subscription was registered with one, so a
  // missing env in prod means we'd silently accept unsigned posts from
  // anyone — anyone with the URL could inject fake video events. In dev
  // the route is most useful while iterating, so we fall back to a
  // logged-warning + reject-without-secret path that doesn't leak details.
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      console.error('websub: refusing POST — WEBSUB_SECRET not configured', { channelId });
      return new NextResponse('Server misconfigured', { status: 500 });
    }
    console.warn('websub: WEBSUB_SECRET not set; rejecting POST in non-production', { channelId });
    return new NextResponse('Signature required', { status: 401 });
  }

  const sigHeader = request.headers.get('x-hub-signature') ?? '';
  const m = /^sha1=([a-f0-9]+)$/i.exec(sigHeader);
  if (!m) return new NextResponse('Missing signature', { status: 400 });
  const expected = createHmac('sha1', secret).update(bodyText).digest('hex');
  const got = m[1]!;
  if (expected.length !== got.length || !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(got, 'hex'))) {
    return new NextResponse('Bad signature', { status: 403 });
  }

  const parsed = parseYoutubeAtom(bodyText);
  if (!parsed) {
    return new NextResponse('Could not parse Atom payload', { status: 400 });
  }
  if (parsed.channelId !== channelId) {
    return new NextResponse('Channel mismatch', { status: 400 });
  }

  const db = getDb();

  // (c) Audit log — keep it for visibility into hub traffic, even though we
  // also handle the snapshot inline below. Marked processed_at = now() so the
  // worker doesn't redo work.
  //
  // RETURNING is load-bearing: ON CONFLICT DO NOTHING returns no rows on a
  // conflict, so an empty `inserted` array means we've already handled this
  // (channel, videoId) pair. YouTube's hub retries notifications when our
  // handler times out or returns 5xx, and without this guard each retry
  // re-fired three YouTube API calls (channels.list + playlistItems.list +
  // videos.list) AND three quota records — multiplying the recorded units
  // far above what Google actually billed.
  const inserted = await db
    .insert(websubEvent)
    .values({
      platform: 'youtube',
      platformChannelId: channelId,
      platformVideoId: parsed.videoId,
      publishedAt: parsed.publishedAt,
      processedAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ id: websubEvent.id });

  if (inserted.length === 0) {
    return new NextResponse(null, { status: 204 });
  }

  // (d) Inline snapshot fetch + upsert. If the channel isn't in our registry,
  // silently 204 — there's no point doing work for an unmonitored channel,
  // and answering 200 keeps the hub happy so it doesn't retry.
  try {
    const link = await findChannelByPlatformId(db, 'youtube', channelId);
    if (link) {
      const snap = await youtubeAdapter.fetchChannelSnapshot(channelId, { lastPolledAt: null });
      const result = await db.transaction(async tx => {
        const applied = await applyChannelSnapshot(tx, {
          channelId: link.channelId,
          platform: 'youtube',
          channelMeta: snap.channel,
          streams: snap.streams,
        });
        // Snapshot locks stay held through cadence publication. A poll lease
        // may coexist with WebSub; its later apply re-reads the committed state.
        // The applied snapshot is a successful refresh, so it advances the
        // success clock too: postponing the next poll without it let the
        // home stale banner fire for a channel that had just been updated.
        const refreshedAt = new Date();
        await tx.update(channelPlatformLink)
          .set({ lastPolledAt: refreshedAt, lastSuccessfulPollAt: refreshedAt,
            pollIntervalSeconds: pickPollIntervalSeconds(applied) })
          .where(eq(channelPlatformLink.id, link.linkId));
        return applied;
      });
      // Keyed on VISIBLE changes, not on `updated`: the snapshot re-reads the
      // ten most recent videos, so `updated` counts matches on every callback
      // and re-baked every tagged ISR variant for hub pings that changed
      // nothing a viewer sees. New streams / transitions / title moves — the
      // things WebSub exists to deliver fast — all count as visible.
      if (result.visibleChanges > 0) {
        revalidateTag('streams', 'max');
        invalidatePublicReads('streams');
        revalidateTag('list-all-channels', 'max');
      }
    }
  } catch (err) {
    // Don't fail the hub callback on a transient YouTube error — the worker
    // poll loop will catch up on the next cron run. Log to stderr; the route
    // returns 204 either way.
    if (err instanceof PlatformError && err.code === 'quota_exceeded') {
      console.warn('websub: quota exceeded; deferring to worker poll', { channelId });
    } else {
      console.error('websub: snapshot upsert failed', err);
    }
  }

  return new NextResponse(null, { status: 204 });
}

// ─── Atom parser ────────────────────────────────────────────────────────────

function parseYoutubeAtom(xml: string): { videoId: string; channelId: string; publishedAt: Date | null } | null {
  // YouTube WebSub payloads:
  //   <feed ...>
  //     <entry>
  //       <yt:videoId>VIDEOID</yt:videoId>
  //       <yt:channelId>UCxxx</yt:channelId>
  //       <published>2024-01-01T00:00:00+00:00</published>
  //       ...
  //     </entry>
  //   </feed>
  const v = /<yt:videoId>\s*([^<]+)\s*<\/yt:videoId>/i.exec(xml);
  const c = /<yt:channelId>\s*([^<]+)\s*<\/yt:channelId>/i.exec(xml);
  const p = /<published>\s*([^<]+)\s*<\/published>/i.exec(xml);
  if (!v || !c) return null;
  return {
    videoId: v[1]!.trim(),
    channelId: c[1]!.trim(),
    publishedAt: p ? new Date(p[1]!.trim()) : null,
  };
}
