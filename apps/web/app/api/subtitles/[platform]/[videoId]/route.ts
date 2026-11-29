/**
 * Subtitle track for the watch-page rail. One indexed Postgres lookup,
 * cached hard at the CDN: tracks only change on a manual re-backfill, so
 * a week of s-maxage plus SWR keeps steady-state viewer traffic entirely
 * off Supabase (egress history says never serve per-view from Postgres).
 * A stream with no track and no job answers 200 `{ status: 'none' }` (cached
 * briefly) rather than 404: the watch page probes this on every view, and a
 * 404 showed up as a console error on every un-subtitled stream.
 */
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1SubtitleTrackStore } from '@/lib/subtitles/d1-track-store';
import { NextResponse, type NextRequest } from 'next/server';
import { getDb, subtitleTrack, subtitleJobStatus, stream, channel, eq, and, visibleStream } from '@tsukimi/db';

import { getCloudflareContext } from '@opennextjs/cloudflare';
import { readSubtitleObjectCached, type SubtitleObjectBucket } from '@/lib/subtitles/object-cache';
import { verifyChallenge } from '@tsukimi/db/subtitle-objects';

export const runtime = 'nodejs';

const HIT_CACHE = 'public, max-age=0, s-maxage=604800, stale-while-revalidate=86400';
const MISS_CACHE = 'public, max-age=0, s-maxage=300';
// Pipeline states change on the order of minutes-to-hours (15-min runner
// ticks, ~1h ASR stages), so a minute of CDN freshness keeps the pill honest
// while a whole audience of pollers costs at most one origin hit per minute.
const STATUS_CACHE = 'public, max-age=0, s-maxage=60';
// The runner re-stamps 'queued' every 15 minutes while it is alive, so a row
// this old means the Mac is asleep or the runner died mid-job. Degrade to
// 'pending' rather than freezing "ASR 45%" on a public page indefinitely.
const STALE_MS = 45 * 60_000;

export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ platform: string; videoId: string }> },
) {
  const { platform, videoId } = await ctx.params;
  if (platform !== 'youtube' && platform !== 'twitch') {
    return NextResponse.json({ error: 'invalid_platform' }, { status: 400 });
  }
  if (!videoId || videoId.length > 128) {
    return NextResponse.json({ error: 'invalid_video_id' }, { status: 400 });
  }
  let challenge: string | null;
  try { challenge=verifyChallenge(request,platform,videoId); }
  catch { return NextResponse.json({error:'unauthorized'},{status:401,headers:{'Cache-Control':'private, no-store'}}); }
  const proofHeaders: Record<string,string>=challenge ? {'X-Subtitle-Verification':challenge,'CDN-Cache-Control':'no-store','Vercel-CDN-Cache-Control':'no-store'} : {};
  const cache=(normal:string)=>challenge ? 'private, no-store' : normal;

  const native = getNativeWebStore(createD1SubtitleTrackStore);
  const db = native ? null : getDb();
  // Moderation gate: cues are keyed by video id, so without this a hidden
  // stream or a de-listed channel would keep serving its transcript.
  const visible = native ? await native.visible(platform, videoId) : await db!
    .select({ id: stream.id })
    .from(stream)
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .where(and(eq(stream.platform, platform), eq(stream.platformVideoId, videoId), eq(stream.isMembersOnly, false), visibleStream))
    .limit(1);
  if (!visible[0]) {
    return NextResponse.json(
      { error: 'not_found' },
      { status: 404, headers: { 'Cache-Control': cache(MISS_CACHE), ...proofHeaders } },
    );
  }
  const rows = native ? await native.track(platform, videoId) : await db!
    .select({
      revision: subtitleTrack.revision,
      sourceLang: subtitleTrack.sourceLang,
      targetLang: subtitleTrack.targetLang,
      model: subtitleTrack.model,
      cues: subtitleTrack.cues,
      payloadKey: subtitleTrack.payloadKey,
      payloadSha256: subtitleTrack.payloadSha256,
      payloadBytes: subtitleTrack.payloadBytes,
      cueCount: subtitleTrack.cueCount,
    })
    .from(subtitleTrack)
    .where(
      and(
        eq(subtitleTrack.platform, platform),
        eq(subtitleTrack.platformVideoId, videoId),
        eq(subtitleTrack.targetLang, 'zh-Hant'),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row) {
    // No track yet — is the local pipeline working on (or queued for) this
    // stream? Rows only exist for genuine candidates, so eligibility gating
    // lives entirely runner-side and non-candidates keep the plain 404.
    const jobs = native ? await native.job(platform, videoId) : await db!
      .select({
        stage: subtitleJobStatus.stage,
        pct: subtitleJobStatus.pct,
        updatedAt: subtitleJobStatus.updatedAt,
      })
      .from(subtitleJobStatus)
      .where(
        and(
          eq(subtitleJobStatus.platform, platform),
          eq(subtitleJobStatus.platformVideoId, videoId),
        ),
      )
      .limit(1);
    // A solo stream 'waiting' for plan capacity may never run: no pill (the
    // /subtitles queue lists it instead).
    const job = jobs[0]?.stage === 'waiting' ? undefined : jobs[0];
    if (job) {
      const stale = Date.now() - new Date(job.updatedAt).getTime() > STALE_MS;
      const stage = stale || job.stage === 'queued' ? 'queued' : job.stage;
      return NextResponse.json(
        {
          videoId,
          status: stage === 'queued' ? 'pending' : 'processing',
          stage,
          pct: stage === 'queued' ? null : job.pct,
        },
        { headers: { 'Cache-Control': cache(STATUS_CACHE), ...proofHeaders } },
      );
    }
    // Not a candidate: the client treats any status other than
    // pending/processing as "no subtitles" (see _subtitles.tsx).
    return NextResponse.json(
      { videoId, status: 'none' },
      { headers: { 'Cache-Control': cache(MISS_CACHE), ...proofHeaders } },
    );
  }
  let cues = row.cues;
  let source = 'inline';
  let store: 'r2' | 'origin' | null = null;
  if (row.payloadKey) {
    try {
      // R2 read-through copy (immutable, content-addressed objects); Supabase
      // Storage stays the writer and the fallback. No binding: direct read.
      // A migration proof must exercise the origin reader itself, so a signed
      // challenge never reads or fills the copy.
      let bucket: SubtitleObjectBucket | undefined, waitUntil: ((p: Promise<unknown>) => void) | undefined;
      if (!challenge) try {
        const cf = getCloudflareContext();
        bucket = (cf.env as { SUBTITLE_OBJECTS?: SubtitleObjectBucket }).SUBTITLE_OBJECTS;
        waitUntil = cf.ctx?.waitUntil?.bind(cf.ctx);
      } catch { /* Not running on Workers (tests, local Node). */ }
      const read = await readSubtitleObjectCached(row, bucket, undefined, waitUntil);
      cues = read.cues as typeof cues;
      store = read.store;
      source = 'object';
    } catch {
      // Dual representation allows a safe migration/rollback window. An
      // object-only failure is transient, never a cached empty subtitle track.
      if (cues == null) return NextResponse.json({error:'temporarily_unavailable'},
        {status:503,headers:{'Cache-Control':'private, no-store','Retry-After':'60'}});
      source = 'inline-fallback';
    }
  }
  if (cues == null) return NextResponse.json({error:'temporarily_unavailable'},
    {status:503,headers:{'Cache-Control':'private, no-store'}});
  return NextResponse.json(
    {
      videoId,
      revision: row.revision,
      sourceLang: row.sourceLang,
      targetLang: row.targetLang,
      model: row.model,
      cues,
    },
    { headers: { 'Cache-Control': cache(source === 'inline-fallback' ? STATUS_CACHE : HIT_CACHE), ...proofHeaders,
      'X-Subtitle-Source': source, ...(source === 'object' ? {'X-Subtitle-Payload-Sha256': row.payloadSha256!} : {}),
      ...(store ? {'X-Subtitle-Store': store} : {}) } },
  );
}
