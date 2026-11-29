/**
 * One-shot bulk-refresh of `performance.duration_seconds` against the
 * YouTube Data API. The catalog occasionally has wrong durations (re-cuts,
 * ingest glitches, manual entries); this route fetches every approved +
 * active YouTube performance, batches the IDs into `videos.list` calls
 * (50 per call, 1 quota unit each), and persists corrections.
 *
 * Triggered manually after deploys when the catalog drifts. The per-track
 * `recordPerformanceDurationAction` keeps individual rows fresh as users
 * play them, so this is a backfill, not a recurring job.
 *
 * Auth: HMAC-SHA256 over the raw body using INTERNAL_API_SECRET, matching
 * /api/internal/revalidate.
 *
 * Body: optional `{ "limit": 300 }` to cap the catalog scan. Defaults to
 * 1000 — the action itself batches in 50s, so this just bounds total work
 * per invocation. Pass repeatedly with cursor-style pagination if the
 * catalog grows beyond that.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getDb, performance, eq, and } from '@tsukimi/db';
import { youtubeAdapter } from '@tsukimi/platform';
import { ensureYouTubeQuotaTracking } from '@/lib/youtube/quota';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1MusicDurationStore, type MusicDurationCorrection } from '@/lib/music/d1-duration-store';

export const runtime = 'nodejs';
// This route can run for tens of seconds when the catalog is large (each
// videos.list batch is one network round-trip). Keep it dynamic so Vercel
// doesn't try to cache the response.
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const secret = process.env.INTERNAL_API_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      console.error('refresh-music-durations: INTERNAL_API_SECRET not configured');
      return new NextResponse('Server misconfigured', { status: 500 });
    }
    return new NextResponse('Signature required', { status: 401 });
  }

  const body = await request.text();
  const sigHeader = request.headers.get('x-tsubaki-signature') ?? '';
  const m = /^sha256=([a-f0-9]+)$/i.exec(sigHeader);
  if (!m) return new NextResponse('Missing signature', { status: 400 });
  const expected = createHmac('sha256', secret).update(body).digest('hex');
  const got = m[1]!;
  if (
    expected.length !== got.length
    || !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(got, 'hex'))
  ) {
    return new NextResponse('Bad signature', { status: 403 });
  }

  let parsed: { limit?: unknown };
  try {
    parsed = body ? JSON.parse(body) : {};
  } catch {
    return new NextResponse('Invalid JSON', { status: 400 });
  }
  const limit = Math.min(
    typeof parsed.limit === 'number' && Number.isFinite(parsed.limit) && parsed.limit > 0
      ? Math.floor(parsed.limit)
      : 1000,
    5000,
  );

  const apiKeysRaw = process.env.YOUTUBE_API_KEYS ?? process.env.YOUTUBE_API_KEY;
  if (!apiKeysRaw) return NextResponse.json({ ok: false, error: 'YouTube API not configured.' }, { status: 500 });
  const apiKeys = apiKeysRaw.split(',').map((k) => k.trim()).filter(Boolean);
  if (apiKeys.length === 0) return NextResponse.json({ ok: false, error: 'YouTube API not configured.' }, { status: 500 });

  // A trusted native request reads and corrects the catalog through D1; the
  // deployed default remains PostgreSQL, which a native request never touches.
  const native = getNativeWebStore(createD1MusicDurationStore);
  const db = native ? null : getDb();
  const rows = native ? await native.candidates(limit) : await db!
    .select({
      id: performance.id,
      platformVideoId: performance.platformVideoId,
      durationSeconds: performance.durationSeconds,
    })
    .from(performance)
    .where(
      and(
        eq(performance.platform, 'youtube'),
        eq(performance.reviewStatus, 'approved'),
        eq(performance.isActive, true),
      ),
    )
    .limit(limit);

  if (rows.length === 0) {
    return NextResponse.json({ ok: true, scanned: 0, updated: 0, missing: 0 });
  }

  const videoIdToRows = new Map<string, typeof rows>();
  const videoIds: string[] = [];
  for (const r of rows) {
    if (!r.platformVideoId) continue;
    const existing = videoIdToRows.get(r.platformVideoId);
    if (existing) existing.push(r);
    else {
      videoIdToRows.set(r.platformVideoId, [r]);
      videoIds.push(r.platformVideoId);
    }
  }

  ensureYouTubeQuotaTracking();
  let fetched: Map<string, number>;
  try {
    fetched = await youtubeAdapter.fetchVideoDurations(videoIds, { signal: request.signal });
  } catch {
    return NextResponse.json({ ok: false, error: 'YouTube lookup unavailable or quota limited.' }, { status: 503 });
  }

  let updated = 0;
  let missing = 0;
  const corrections: MusicDurationCorrection[] = [];
  for (const r of rows) {
    const seconds = fetched.get(r.platformVideoId);
    if (!seconds) {
      missing += 1;
      continue;
    }
    if (r.durationSeconds === seconds) continue;
    if (native) corrections.push({ id: r.id, seconds });
    else await db!
      .update(performance)
      .set({ durationSeconds: seconds, updatedAt: new Date() })
      .where(eq(performance.id, r.id));
    updated += 1;
  }
  // D1 has no interactive transaction: all corrections of this request commit
  // in one atomic batch. An unknown outcome throws and is never retried here.
  if (native && corrections.length > 0) await native.apply(corrections, new Date());

  return NextResponse.json({ ok: true, scanned: rows.length, updated, missing });
}
