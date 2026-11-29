/**
 * Watch-progress heartbeat sink.
 *
 * A Route Handler rather than a Server Action — unlike every other write on
 * the watch page, this one has to survive page teardown. The final flush
 * fires from `pagehide`, where the only requests the browser is guaranteed to
 * keep alive are `fetch(..., { keepalive: true })` and `sendBeacon`; a Server
 * Action invocation is cancelled with the rest of the document. Both flush
 * paths and the periodic heartbeat post here so there is exactly one write
 * path to reason about.
 *
 * Always 204s. The client cannot act on a failure — playback is unaffected
 * either way — and a heartbeat that returns 500 on every tick for a signed-out
 * or rate-limited viewer would just fill the browser console with noise.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { recordWatchProgress } from '@/lib/watch-history/queries';
import { consume } from '@/lib/security/rate-limit';
import { isUuid } from '@/lib/utils';

export const runtime = 'nodejs';

// Built per request, never shared. A single module-level NextResponse would be
// handed to every invocation in a warm lambda, and a Response is a one-shot
// object — reusing one is a latent correctness bug even when the body is null.
const noContent = () => new NextResponse(null, { status: 204 });

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session?.profile) return noContent();

    // The client heartbeats every 30s and flushes on teardown, so a viewer
    // with several tabs open legitimately produces a handful of writes a
    // minute. 60/min leaves room for that while capping a scripted loop.
    const gate = consume(`watch-progress:${session.profile.id}`, 60, 60 * 1000);
    if (!gate.allowed) return noContent();

    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') return noContent();

    const { streamId, positionSeconds, durationSeconds } = body as Record<string, unknown>;
    if (typeof streamId !== 'string' || !isUuid(streamId)) return noContent();

    await recordWatchProgress({
      userId: session.profile.id,
      streamId,
      positionSeconds: asSeconds(positionSeconds),
      durationSeconds: asSeconds(durationSeconds),
    });
    return noContent();
  } catch {
    // recordWatchProgress already swallows its own failures; this guard
    // covers a malformed body or a session lookup that throws.
    return noContent();
  }
}

function asSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}
