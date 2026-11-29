import { CollabRefreshThrottled, createCollabRefreshCache } from '@/lib/collaborators/refresh-cache';
import { loadCollabSnapshot } from '@/lib/collaborators/refresh-query';
import {
  COLLAB_MAX_BYTES,
  collabSnapshotSchema,
} from '@/lib/collaborators/refresh';

export const runtime = 'nodejs';
export const maxDuration = 10;
const load = createCollabRefreshCache(loadCollabSnapshot);
const noStore = { 'Cache-Control': 'no-store' };

export async function GET(
  request: Request,
  ctx: { params: Promise<{ streamId: string }> },
) {
  // Rollout stays opt-in until quota headroom and real-provider playback have
  // been reviewed. A disabled deployment performs no database work here.
  if (process.env.WATCH_COLLAB_REFRESH_ENABLED !== '1')
    return new Response(null, { status: 204, headers: noStore });
  const { streamId } = await ctx.params;
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      streamId,
    )
  ) {
    return new Response(null, { status: 400, headers: noStore });
  }
  const revision = new URL(request.url).searchParams.get('revision') ?? '';
  if (revision && !/^[a-f0-9]{32}$/.test(revision))
    return new Response(null, { status: 400, headers: noStore });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const snapshot = await Promise.race([
      load(streamId.toLowerCase(), revision),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('collaborator deadline')),
          6000,
        );
      }),
    ]);
    if (!snapshot) return new Response(null, { status: 404, headers: noStore });
    const body = JSON.stringify(collabSnapshotSchema.parse(snapshot));
    if (Buffer.byteLength(body) > COLLAB_MAX_BYTES)
      throw new Error('collaborator payload budget');
    return new Response(body, {
      headers: {
        'Content-Type': 'application/json',
        // Shared cache TTL on both Cache-Control (Cloudflare response-cache.mjs)
        // and Vercel-CDN-Cache-Control; no personal state, cookies or ISR writes.
        'Cache-Control': 'public, max-age=0, s-maxage=60, must-revalidate',
        'Vercel-CDN-Cache-Control': 'public, s-maxage=60',
      },
    });
  } catch (error) {
    if (error instanceof CollabRefreshThrottled) {
      return new Response(null, {
        status: 429,
        headers: { ...noStore, 'Retry-After': String(error.retryAfterSeconds) },
      });
    }
    // Never turn a timeout/failure into a successful empty collaboration list.
    return new Response(null, {
      status: 503,
      headers: { ...noStore, 'Retry-After': '120' },
    });
  } finally {
    clearTimeout(timer);
  }
}
