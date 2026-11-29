import { getDb, sql, executeYouTubeCommit } from '@tsukimi/db';
import { resolveYouTubeDailyQuotaLimit, admissionStartedAt, YouTubeDispatchAuthorization, type YouTubeAdmissionReceipt } from '@tsukimi/platform';
import { clientIp, consume } from '@/lib/security/rate-limit';
import { createCommentsCache, fetchCommentsPage, parseCommentsQuery } from '@/lib/youtube/comments';
import type { CommentsPage } from '@/lib/youtube/comments-types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 10;
const noStore = { 'Cache-Control': 'no-store' };
const apiKey = () => (process.env.YOUTUBE_API_KEYS ?? process.env.YOUTUBE_API_KEY ?? '').split(',').map(s => s.trim()).find(Boolean);
const load = createCommentsCache(async query => {
  const key = apiKey();
  if (!key) return { state: 'unavailable', comments: [] };
  if (!consume('youtube-comments:origin', 120, 3600_000).allowed) return { state: 'limited', comments: [] };
  const started = admissionStartedAt();
  const [row] = await executeYouTubeCommit(getDb, sql`
    SELECT reserve_youtube_comments_v2(${query.video},${key.slice(-6)},
      ${Math.min(60000, resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT))}::integer) AS claim
  `, 2500) as { claim: { state: string; permit: YouTubeAdmissionReceipt } | null }[];
  if (row?.claim?.state !== 'ok') return { state: row?.claim?.state === 'limited' ? 'limited' : 'unavailable', comments: [] };
  return fetchCommentsPage(query, key, fetch, new YouTubeDispatchAuthorization(row.claim.permit, started));
});

export async function GET(request: Request, context: { params: Promise<{ videoId: string }> }) {
  if (process.env.YOUTUBE_COMMENTS_ENABLED === '0' || !apiKey())
    return Response.json({ state: 'unavailable', comments: [] } satisfies CommentsPage, { status: 503, headers: noStore });
  const { videoId } = await context.params;
  let query;
  try { query = parseCommentsQuery(videoId, new URL(request.url).searchParams, apiKey()!); }
  catch { return Response.json({ state: 'unavailable', comments: [] }, { status: 400, headers: noStore }); }
  if (!consume('youtube-comments:ip:' + clientIp(request), 12, 60_000).allowed)
    return Response.json({ state: 'limited', comments: [] }, { status: 429, headers: { ...noStore, 'Retry-After': '60' } });
  const page = await load(query);
  const success = page.state === 'ok' || page.state === 'disabled';
  return Response.json(page, { status: success ? 200 : page.state === 'limited' ? 429 : 503,
    headers: success ? {
      'Cache-Control': 'public, max-age=0, must-revalidate',
      'Vercel-CDN-Cache-Control': 'public, s-maxage=300',
    } : { ...noStore, 'Retry-After': '60' },
  });
}
