/**
 * In-memory sliding-window rate limiter.
 *
 * Scope: deters casual scraping and per-account abuse — keystroke-spam on
 * /api/search, mass favorite-toggle from a script, repeat onboarding submits
 * from a fake-account farm. State is per-process, so requests served by
 * different Vercel instances each get their own counter; coordinated
 * distributed attacks are not the threat model this addresses (Vercel's
 * platform-level WAF handles that). For stronger guarantees, swap the Map
 * here for an Upstash Redis client without touching call sites.
 *
 * Implementation: fixed-time-window with opportunistic GC. Each bucket key
 * tracks its current window's count and start time. On `consume`, if the
 * window has elapsed we reset; otherwise we increment. Once per ~1k calls we
 * sweep expired buckets so the Map doesn't grow unboundedly under churn
 * (each entry is ~80 bytes, so 1M unique IPs/users would be ~80 MB before GC
 * — well under Vercel's 1024 MB ceiling, but we GC anyway as defense).
 */

interface Bucket {
  count: number;
  windowStart: number;
}

const buckets = new Map<string, Bucket>();
let opsSinceGc = 0;
const GC_EVERY_N_OPS = 1000;

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  retryAfterSeconds: number;
}

export function consume(key: string, limit: number, windowMs: number): RateLimitResult {
  const now = Date.now();
  const bucket = buckets.get(key);

  if (!bucket || now - bucket.windowStart >= windowMs) {
    buckets.set(key, { count: 1, windowStart: now });
    maybeGc(now);
    return {
      allowed: true,
      remaining: limit - 1,
      resetAt: now + windowMs,
      retryAfterSeconds: Math.ceil(windowMs / 1000),
    };
  }

  bucket.count += 1;
  const allowed = bucket.count <= limit;
  const resetAt = bucket.windowStart + windowMs;
  return {
    allowed,
    remaining: Math.max(0, limit - bucket.count),
    resetAt,
    retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)),
  };
}

function maybeGc(now: number): void {
  opsSinceGc += 1;
  if (opsSinceGc < GC_EVERY_N_OPS) return;
  opsSinceGc = 0;
  for (const [key, bucket] of buckets) {
    // Drop buckets whose window has elapsed by more than an hour. We keep
    // recently-elapsed buckets so a returning user inside the same window
    // isn't accidentally reset; an hour past expiry is safely stale.
    if (now - bucket.windowStart > 60 * 60 * 1000) {
      buckets.delete(key);
    }
  }
}

/**
 * Extract the client IP from request headers. Prefers platform-injected
 * headers (`cf-connecting-ip`, `x-vercel-forwarded-for`, `x-real-ip`) over
 * `x-forwarded-for`.
 * Returns the literal `'unknown'` when none is set so the bucket key is
 * still deterministic — bucketing all unknown-IP traffic together is the
 * conservative default (better than letting an absent header bypass limits).
 */
export function clientIp(request: Request): string {
  return ipFromHeaders(request.headers);
}

/**
 * Header-only variant for server actions, where there is no `Request` object
 * — Next's `headers()` helper returns a Headers-like reader instead.
 */
export function ipFromHeaders(headers: { get(name: string): string | null }): string {
  // Platform-injected headers first. On Cloudflare `cf-connecting-ip` is the
  // only one a client cannot set (the Worker entry also overwrites x-real-ip
  // and drops x-vercel-forwarded-for); the Vercel headers remain for Node.
  const platform = headers.get('cf-connecting-ip') ?? headers.get('x-vercel-forwarded-for') ?? headers.get('x-real-ip');
  if (platform) return platform.trim();
  // XFF fallback: take the RIGHTMOST hop — the value appended by the proxy
  // closest to us — not the leftmost, which is client-appendable and would
  // let each request mint its own rate-limit bucket.
  const xff = headers.get('x-forwarded-for');
  if (xff) {
    const hops = xff.split(',').map((s) => s.trim()).filter(Boolean);
    const last = hops[hops.length - 1];
    if (last) return last;
  }
  return 'unknown';
}

/**
 * Convenience for server actions where you have a session userId. Falls
 * back to a fixed string if the action runs unauthenticated — caller should
 * always pair this with an auth check, so the fallback only matters as a
 * safety net.
 */
export function userKey(scope: string, userId: string | null | undefined): string {
  return `${scope}:${userId ?? 'anon'}`;
}
