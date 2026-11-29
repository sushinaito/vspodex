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
 * A one-shot request accepts an optional limit (default 1000, maximum 5000).
 * For a complete scan, send { "limit": 300, "cursor": null }, then supply
 * each returned nextCursor until it is null. A full last page may be followed
 * by one empty page. Paginated reads use the immutable performance UUID.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { readSignedInternalBody } from '@/lib/security/internal-webhook';
import { getDb, performance, eq, and, asc, gt } from '@tsukimi/db';
import { youtubeAdapter } from '@tsukimi/platform';
import { isUuid } from '@/lib/utils';
import { ensureYouTubeQuotaTracking } from '@/lib/youtube/quota';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1MusicDurationStore, type MusicDurationCorrection } from '@/lib/music/d1-duration-store';

export const runtime = 'nodejs';
// This route can run for tens of seconds when the catalog is large (each
// videos.list batch is one network round-trip). Keep it dynamic so Vercel
// doesn't try to cache the response.
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const body = await readSignedInternalBody(request);
  if (body instanceof Response) return body;

  let parsed: { limit?: unknown; cursor?: unknown };
  try {
    parsed = body ? JSON.parse(body) : {};
  } catch {
    return new NextResponse('Invalid JSON', { status: 400 });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return new NextResponse('Expected a JSON object', { status: 400 });
  }
  const rawCursor = parsed.cursor;
  if (rawCursor != null && (typeof rawCursor !== 'string' || !isUuid(rawCursor))) {
    return new NextResponse('Invalid cursor', { status: 400 });
  }
  const cursor = typeof rawCursor === 'string' ? rawCursor.toLowerCase() : rawCursor;
  const paginated = cursor !== undefined;
  const limit = Math.min(
    typeof parsed.limit === 'number' && Number.isFinite(parsed.limit) && parsed.limit > 0
      ? Math.max(1, Math.floor(parsed.limit))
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
  const rows = native ? await native.candidates(limit, cursor) : await db!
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
        cursor ? gt(performance.id, cursor) : undefined,
      ),
    )
    .orderBy(...(paginated ? [asc(performance.id)] : []))
    .limit(limit);

  const page = paginated ? { nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null } : {};

  if (rows.length === 0) {
    return NextResponse.json({ ok: true, scanned: 0, updated: 0, missing: 0, ...page });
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

  return NextResponse.json({ ok: true, scanned: rows.length, updated, missing, ...page });
}
