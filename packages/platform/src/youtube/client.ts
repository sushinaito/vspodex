/**
 * YouTube Data API v3 HTTP client: key rotation, per-request timeouts, and
 * quota accounting. Callers never talk to this directly — `YouTubeAdapter`
 * composes it.
 *
 * Strict admission shares the configured project's ordinary budget across keys;
 * search has a separate 100-attempt daily bucket. Legacy accounting retains its
 * historical per-operation costs until the verified fresh-day cutover.
 */
import { PlatformError } from '../types';
import { readYouTubeJson } from './body';
import { youtubeQuotaDay } from './quota-day';
import { admissionStartedAt, admissionClock, assertYouTubeTransportHealthy, failYouTubeTransport, type YouTubeAdmission, type YouTubeDispatchAuthorization } from './admission';

const YT_API = 'https://www.googleapis.com/youtube/v3';

export type QuotaOp =
  | 'channels.list'
  | 'playlists.list'
  | 'playlistItems.list'
  | 'videos.list'
  | 'search.list';

/** Estimated unit cost per YouTube Data API v3 operation. */
export const YT_OP_COST: Record<QuotaOp, number> = {
  'channels.list': 1,
  'playlists.list': 1,
  'playlistItems.list': 1,
  'videos.list': 1,
  // Legacy reporting/feature policy only. Strict admission charges the separate
  // search bucket once per attempted HTTP request, including failed responses.
  'search.list': 100,
};

export interface YouTubeAdapterOptions {
  /** Awaited committed admission; absent configuration fails closed when required. */
  beforeRequest?: YouTubeAdmission;
  requireAdmission?: boolean;
  /** One or more API keys; calls are spread round-robin. */
  apiKeys: string[];
  /** Optional fetch override (for tests). */
  fetch?: typeof fetch;
  /**
   * Maximum wall time for one YouTube API request. The worker supplies a
   * daemon-lifetime AbortSignal, so the adapter must layer its own deadline
   * instead of treating that signal as the request timeout.
   */
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  /**
   * Legacy only: called after every successful API call with the estimated unit cost,
   * a short operation tag (`channels.list`, `playlistItems.list`, `videos.list`),
   * and the last 6 chars of the API key used. Use this to record usage to
   * a database without coupling this package to any storage layer.
   */
  onQuotaSpent?: (cost: number, op: QuotaOp, apiKeySuffix: string) => void;
}

export class YouTubeClient {
  private keyIndex = 0;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: YouTubeAdapterOptions) {
    if (opts.apiKeys.length === 0) {
      throw new Error('YouTubeAdapter requires at least one API key');
    }
    // Cloudflare Workers throws "Illegal invocation" if globalThis.fetch is
    // called via `this.fetchImpl(...)` because the captured reference loses
    // its `this`. Bind to globalThis to keep both Workers and Node happy.
    this.fetchImpl = opts.fetch ?? fetch.bind(globalThis);
  }

  private nextKey(): string {
    const key = this.opts.apiKeys[this.keyIndex % this.opts.apiKeys.length]!;
    this.keyIndex += 1;
    return key;
  }

  buildUrl(path: string, params: Record<string, string>): URL {
    const url = new URL(YT_API + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('key', this.nextKey());
    return url;
  }

  async callJson<T>(url: URL, op: QuotaOp, signal?: AbortSignal, prepaid?: YouTubeDispatchAuthorization, onDispatch?: () => void): Promise<T> {
    signal?.throwIfAborted();
    assertYouTubeTransportHealthy();
    const keyAtSend = url.searchParams.get('key') ?? '';
    const bucket = op === 'search.list' ? 'search' : 'ordinary';
    const authorization = prepaid ?? await this.opts.beforeRequest?.({ bucket, keySuffix: keyAtSend.slice(-6), attempts: 1 }, signal);
    if (!authorization && this.opts.requireAdmission) {
      throw new PlatformError('YouTube admission is not configured', undefined, 'quota_exceeded');
    }
    let legacy = !authorization;
    let res: Response;
    const timeoutMs=Math.min(this.opts.requestTimeoutMs ?? 30_000,30_000);
    const started=admissionStartedAt();
    const assertLifetime=(phase:'headers'|'body'|'rejection')=>{
      const wall=admissionClock.wall()-started.wall, mono=admissionClock.monotonic()-started.monotonic;
      // Fixed-size, key-free evidence travels through existing error/health logs.
      const failure=(kind:'clock_discontinuity'|'unaccounted_overrun'):never=>{
        const value=(n:number)=>Number.isFinite(n)?n:String(n);
        const receipt=authorization?.receipt;
        const diagnostic={kind,phase,wallMs:value(wall),monotonicMs:value(mono),timeoutMs,
          serverNowMs:receipt?.serverNowMs ?? null,expiresAtMs:receipt?.expiresAtMs ?? null};
        return failYouTubeTransport('request clock/lifetime discontinuity '+JSON.stringify(diagnostic));
      };
      if (!Number.isFinite(wall) || !Number.isFinite(mono) || wall<0 || mono<0 || Math.abs(wall-mono)>5000)
        failure('clock_discontinuity');
      if (Math.max(wall,mono)>timeoutMs+5000) {
        // A delayed abort/body continuation does not invalidate a committed
        // strict debit. Contain it to this request only when its entire possible
        // server-time interval remains within that charged Pacific day. Use the
        // receipt's latest dispatch time, not a potentially offset local clock.
        // Unknown accounting and day-crossing overruns still require recovery.
        const receipt=authorization?.receipt;
        const latest=new Date((receipt?.expiresAtMs ?? NaN)+Math.max(wall,mono));
        const accounted=receipt && !receipt.legacy && receipt.chargedDays.includes(receipt.day)
          && Number.isFinite(latest.getTime())
          && youtubeQuotaDay(new Date(receipt.serverNowMs))===receipt.day
          && youtubeQuotaDay(latest)===receipt.day;
        if (!accounted) failure('unaccounted_overrun');
        // Status frames can prepay two chunks. Neither the failed request nor
        // any unused chunk may reuse this authority after a contained overrun.
        authorization!.retire();
      }
      if (Math.max(wall,mono)>=timeoutMs)
        throw new PlatformError('YouTube request aborted (timeout)',undefined,'rate_limited');
    };
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      signal?.throwIfAborted();
      if (authorization) legacy = authorization.consume(bucket, keyAtSend.slice(-6)).legacy;
      // Web runtimes understand cache; Workers accepts the common fields.
      const requestOptions = {method: 'GET', cache: 'no-store' as const, signal: requestSignal};
      onDispatch?.();
      res = await this.fetchImpl(url.toString(), requestOptions);
    } catch (err) {
      assertLifetime('rejection');
      // AbortSignal.timeout fires AbortError when the deadline elapses. Surface
      // it as rate_limited so the existing backoff path takes over (the
      // PlatformError code enum doesn't include 'timeout').
      if (
        err instanceof Error &&
        (err.name === 'AbortError' || err.name === 'TimeoutError')
      ) {
        throw new PlatformError('YouTube request aborted (timeout)', err, 'rate_limited');
      }
      throw err;
    }
    try { assertLifetime('headers'); } catch(err) { void res.body?.cancel().catch(()=>{}); throw err; }
    if (res.status === 200) {
      // Strict requests were debited before dispatch, including failures.
      // Preserve the historical success ledger only during legacy preparation.
      if (legacy) this.opts.onQuotaSpent?.(YT_OP_COST[op], op, keyAtSend.slice(-6));
      try { return await readYouTubeJson(res, requestSignal, this.opts.maxResponseBytes) as T; }
      finally { assertLifetime('body'); }
    }
    let body: any = null;
    try {
      body = await readYouTubeJson(res, requestSignal, this.opts.maxResponseBytes);
    } catch {
      // A malformed error body may still be classified by HTTP status.
    } finally {
      // Parsing/aborts must not swallow a deadline or a latched clock failure.
      assertLifetime('body');
    }
    const reason = body?.error?.errors?.[0]?.reason as string | undefined;
    // Distinguish daily-quota exhaustion (403 + quotaExceeded) from per-minute
    // rate limiting (429 or 403 + rateLimitExceeded). The poll loop branches
    // on 'quota_exceeded' specifically to back off until Pacific rollover; 429
    // gets routed through the generic rate_limited path.
    if (res.status === 403 && reason === 'quotaExceeded') {
      throw new PlatformError(`YouTube quota exceeded (${reason})`, body, 'quota_exceeded');
    }
    if (res.status === 429 || (res.status === 403 && reason === 'rateLimitExceeded')) {
      throw new PlatformError(`YouTube rate limited (${reason ?? res.statusText})`, body, 'rate_limited');
    }
    if (res.status === 401 || res.status === 403) {
      throw new PlatformError(`YouTube unauthorized: ${reason ?? res.statusText}`, body, 'unauthorized');
    }
    if (res.status === 404) {
      throw new PlatformError('YouTube resource not found', body, 'not_found');
    }
    // 400 is a permanently malformed request — almost always an id we stored
    // that YouTube will never accept again. Coded so callers can retire the
    // record instead of rethrowing and abandoning the rest of their batch.
    if (res.status === 400) {
      throw new PlatformError(
        `YouTube bad request: ${reason ?? res.statusText}`,
        body,
        'bad_request',
      );
    }
    throw new PlatformError(`YouTube API error ${res.status}: ${reason ?? res.statusText}`, body);
  }
}
