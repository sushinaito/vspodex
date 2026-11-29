/**
 * Internal cache-invalidation webhook. The worker calls this after a poll
 * tick that actually changed DB state (new stream, status transition, viewer
 * count delta) so the home-page `unstable_cache` for `streams` drops within
 * ~1 second instead of waiting out its 15–30s revalidate window.
 *
 * Auth: HMAC-SHA256 over the raw request body using INTERNAL_API_SECRET,
 *   sent as `x-tsubaki-signature: sha256=<hex>`. Same secret on web and
 *   worker. Constant-time compare via timingSafeEqual.
 *
 * Body: `{ "tags": ["streams", ...] }`. Each is passed to `revalidateTag`.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { revalidateTag } from 'next/cache';
import { invalidatePublicReads } from '@/lib/cache/public-read-cache';

export const runtime = 'nodejs';

// 'clips' was missing while the worker's clip sweeps already pushed it, so
// clip ingests silently invalidated nothing and clip data caches waited out
// their 300-600s TTLs (lib/clips/queries.ts) instead.
const ALLOWED_TAGS = new Set(['streams', 'poll-freshness', 'list-all-channels', 'clips']);

export async function POST(request: NextRequest) {
  const secret = process.env.INTERNAL_API_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      console.error('revalidate: refusing POST — INTERNAL_API_SECRET not configured');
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
    expected.length !== got.length ||
    !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(got, 'hex'))
  ) {
    return new NextResponse('Bad signature', { status: 403 });
  }

  let parsed: { tags?: unknown };
  try {
    parsed = JSON.parse(body);
  } catch {
    return new NextResponse('Invalid JSON', { status: 400 });
  }
  if (!parsed || !Array.isArray(parsed.tags) || parsed.tags.length === 0) {
    return new NextResponse('Missing tags', { status: 400 });
  }

  const invalidated: string[] = [];
  for (const t of parsed.tags) {
    if (typeof t !== 'string' || !ALLOWED_TAGS.has(t)) continue;
    // 'max' = stale-while-revalidate: readers keep getting the stale entry
    // while it refreshes in the background. The worker fires this every ~30s,
    // so SWR avoids a blocking cold fill on every invalidation (the blocking
    // path is where the unstable_cache race lives — see lib/cached-query.ts).
    revalidateTag(t, 'max');
    invalidatePublicReads(t);
    invalidated.push(t);
  }
  return NextResponse.json({ ok: true, invalidated });
}
