import { NextResponse } from 'next/server';
import { externalLiveEnabled } from '@tsukimi/db';
import { ExternalLiveThrottled } from '@/lib/external-live/cache';
import {
  getExternalLive,
  requestExternalLiveInterest,
  validExternalLiveParams,
} from '@/lib/external-live/queries';
import { EXTERNAL_LIVE_MAX_RESPONSE_BYTES, type ExternalLiveInterestReason } from '@/lib/external-live/types';

export const dynamic = 'force-dynamic';
export const maxDuration = 10;

/** Never log the error itself: Drizzle messages contain SQL and driver causes
 * can contain connection URLs. Only bounded categories/codes are observable. */
function failureDiagnostic(error: unknown): { category: string; code?: string } {
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 4 && error && typeof error === 'object' && !seen.has(error); depth++) {
    seen.add(error);
    const value = error as { code?: unknown; name?: unknown; cause?: unknown };
    if (typeof value.code === 'string' && /^[0-9A-Z]{5}$/.test(value.code))
      return { category: 'database', code: value.code };
    if (typeof value.code === 'string' && ['CONNECT_TIMEOUT', 'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT'].includes(value.code))
      return { category: 'connection', code: value.code };
    if (value.name === 'ZodError') return { category: 'validation' };
    if (value.name === 'AbortError' || value.name === 'TimeoutError') return { category: 'deadline' };
    error = value.cause;
  }
  return { category: 'unknown' };
}

function failedRequest(error: unknown, method: 'GET' | 'POST', platform: string): Response {
  if (error instanceof ExternalLiveThrottled) {
    return new Response(null, {
      status: 429,
      headers: { 'Cache-Control': 'no-store', 'Retry-After': String(error.retryAfterSeconds) },
    });
  }
  console.error('[external-live] request failed', { method, platform, ...failureDiagnostic(error) });
  return NextResponse.json(
    { error: 'Live status temporarily unavailable' },
    { status: 503, headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ streamerId: string; platform: string }> },
) {
  const { streamerId, platform } = await params;
  if (!externalLiveEnabled()) return new Response(null, { status: 404 });
  if (!validExternalLiveParams(streamerId, platform))
    return new Response(null, { status: 400 });
  try {
    const result = await getExternalLive(streamerId, platform);
    if (!result)
      return new Response(null, {
        status: 404,
        headers: { 'Cache-Control': 'no-store' },
      });
    if (
      Buffer.byteLength(JSON.stringify(result)) >
      EXTERNAL_LIVE_MAX_RESPONSE_BYTES
    )
      throw new Error('Snapshot too large');
    return NextResponse.json(result, {
      headers: { 'Cache-Control': 'public, max-age=0, s-maxage=30' },
    });
  } catch (error) {
    return failedRequest(error, 'GET', platform);
  }
}

/** `?reason=cup-start`: a hint the server validates against its own state;
 * any other value is a malformed request. No caller-supplied priority exists
 * (the old `?priority=` is still ignored). */
function parseInterestReason(params: URLSearchParams): ExternalLiveInterestReason | 'invalid' | null {
  const reason = params.get('reason');
  if (reason === null) return null;
  return reason === 'cup-start' ? { kind: 'cup-start' } : 'invalid';
}

export async function POST(request: Request, { params }: { params: Promise<{ streamerId: string; platform: string }> }) {
  if (!externalLiveEnabled()) return new Response(null, { status: 404 });
  const url = new URL(request.url);
  if (request.headers.get('origin') !== url.origin)
    return new Response(null, { status: 403 });
  const { streamerId, platform } = await params;
  if (!validExternalLiveParams(streamerId,platform)) return new Response(null,{status:400});
  const reason = parseInterestReason(url.searchParams);
  if (reason === 'invalid') return new Response(null, { status: 400 });
  try {
    const result = reason
      ? await requestExternalLiveInterest(streamerId, platform, undefined, reason)
      : await requestExternalLiveInterest(streamerId,platform);
    if (!result) return new Response(null,{status:404,headers:{'Cache-Control':'no-store'}});
    return NextResponse.json(result,{
      status:result.status==='queued' ? 202 : result.status==='deferred' ? 200 : 503,
      headers:{'Cache-Control':'no-store','Retry-After':String(result.retryAfterSeconds)},
    });
  } catch (error) { return failedRequest(error, 'POST', platform); }
}
