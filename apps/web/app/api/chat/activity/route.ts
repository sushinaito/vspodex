import { NextResponse, type NextRequest } from 'next/server';
import { parsePublicChatActivityScope } from '@/lib/chat/activity-shared';
import {
  getPublicChatActivityLog,
  listPublicChatActivity,
} from '@/lib/chat/public-activity-queries';
import { clientIp, consume } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HIT_CACHE = 'public, max-age=0, s-maxage=900, stale-while-revalidate=86400';
const MISS_CACHE = 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400';

export async function GET(request: NextRequest) {
  const slug = request.nextUrl.searchParams.get('slug')?.trim() ?? null;
  const initialSlug = request.nextUrl.searchParams.get('initial')?.trim() ?? null;
  const scope = parsePublicChatActivityScope(request.nextUrl.searchParams.get('scope'));
  if ((slug !== null && (!slug || slug.length > 128)) || (initialSlug?.length ?? 0) > 128) {
    return NextResponse.json(
      { error: 'invalid_slug' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  if (scope === null) {
    return NextResponse.json(
      { error: 'invalid_scope' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  // This route is public, middleware-excluded and keyed at the CDN on a
  // caller-controlled query string, so the CDN alone does not bound origin
  // work: every distinct `?slug=` / `?initial=` value is a MISS that runs the
  // queries. A real visitor issues one rail fetch per page load and one log
  // fetch per member click; 30 per 10 s per IP leaves room for a fast browse
  // and shuts a `for i in $(seq …)` loop out after its first burst — the
  // same gate /api/search uses. Only MISSes reach this code, so a cached
  // viewer never sees it.
  const gate = consume(`chat-activity:${clientIp(request)}`, 30, 10_000);
  if (!gate.allowed) {
    return NextResponse.json(
      { error: 'rate_limited' },
      {
        status: 429,
        headers: { 'Cache-Control': 'no-store', 'Retry-After': String(gate.retryAfterSeconds) },
      },
    );
  }

  try {
    // Log-only mode keeps member switches small. It lives in this same route
    // as the rail so a warm serverless instance can reuse its Supabase pool
    // instead of each endpoint requiring its own pg_type bootstrap connection.
    if (slug !== null) {
      const log = await getPublicChatActivityLog(slug, scope);
      if (!log) {
        return NextResponse.json(
          { error: 'not_found' },
          { status: 404, headers: { 'Cache-Control': MISS_CACHE } },
        );
      }
      return NextResponse.json(
        { log },
        { headers: { 'Cache-Control': HIT_CACHE } },
      );
    }

    const channels = await listPublicChatActivity(scope);
    // An `initial` that names no roster member used to fall through to the
    // default pane and be stored under its own CDN key — an unbounded key
    // space, each entry a full rail render, from any string a caller cares to
    // mint. Redirect to the canonical rail instead: the browser follows it
    // transparently (the deep link still lands on the first member, as
    // before), the CDN holds a few-byte 302 under the bogus key for the
    // 404-tier TTL, and the set of real rail payloads stays bounded by the
    // roster (one per member plus the bare URL).
    if (initialSlug && !channels.some((channel) => channel.slug === initialSlug)) {
      const canonical = new URL('/api/chat/activity', request.nextUrl);
      if (scope === 'own') canonical.searchParams.set('scope', 'own');
      return NextResponse.redirect(canonical, {
        status: 302,
        headers: { 'Cache-Control': MISS_CACHE },
      });
    }
    // The first pane is always visible, so return that one bounded log in the
    // rail response. This removes a browser waterfall and, more importantly
    // for the free tier, keeps the two dependent reads on one warm DB pool.
    const initialEntry =
      (initialSlug ? channels.find((channel) => channel.slug === initialSlug) : null)
      ?? channels.find((channel) => channel.messageCount > 0)
      ?? channels[0]
      ?? null;
    const initialLog = initialEntry
      ? await getPublicChatActivityLog(initialEntry.slug, scope)
      : null;
    return NextResponse.json(
      { channels, initialLog },
      { headers: { 'Cache-Control': HIT_CACHE } },
    );
  } catch (error) {
    console.error('public chat activity: query failed', {
      slug,
      initialSlug,
      scope,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'temporarily_unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
