import type { D1Database } from '@cloudflare/workers-types';
import { usageDay, validFlags, type UsageFlags } from '../lib/usage/events';
import { emptySnapshot, type UsageSnapshot } from '../lib/usage/model';

type Scope = UsageSnapshot['scope'];
interface BrowserBatch {
  day: string;
  visitor: string;
  account: null;
  flags: UsageFlags;
  limited: boolean;
}
// The binding subset comes from Wrangler's generated Env declaration.
type UsageEnv = Pick<CloudflareEnv, 'PRODUCT_USAGE_DB' | 'PRODUCT_USAGE_ENABLED' | 'PRODUCT_USAGE_SCOPE' | 'PRODUCT_USAGE_RATE_LIMITER'>;
const answer = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const keys = (value: object, expected: string[]) => {
  const actual = Object.keys(value);
  return actual.length === expected.length && actual.every((k) => expected.includes(k));
};
function validBatch(value: unknown): value is BrowserBatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const b = value as Record<string, unknown>;
  return keys(b, ['day', 'visitor', 'account', 'flags', 'limited']) &&
    b.day === usageDay() && typeof b.visitor === 'string' && uuid.test(b.visitor) &&
    b.account === null && typeof b.limited === 'boolean' && validFlags(b.flags) &&
    keys(b.flags, ['exposed', 'attempted', 'succeeded', 'failed', 'engaged']);
}

/** Runs before OpenNext: no session, Postgres, KV or external API calls. */
export async function collectProductUsage(request: Request, env: UsageEnv): Promise<Response> {
  const scope = env.PRODUCT_USAGE_SCOPE;
  if (env.PRODUCT_USAGE_ENABLED !== '1' || !env.PRODUCT_USAGE_DB || !env.PRODUCT_USAGE_RATE_LIMITER ||
      (scope !== 'production' && scope !== 'preview')) return answer(403);
  const url = new URL(request.url);
  const expectedHost = scope === 'production' ? 'www.vspodex.app' : 'staging.vspodex.app';
  if (url.hostname !== expectedHost || request.headers.get('origin') !== url.origin ||
      request.headers.get('dnt') === '1' || request.headers.get('sec-gpc') === '1') return answer(403);
  if (request.method !== 'POST') return answer(405);
  if (Number(request.headers.get('content-length')) > 1024) return answer(413);
  try {
    // Best-effort local abuse guard, not the exact global daily accounting.
    // Use Cloudflare's injected IP, never a client-supplied forwarded header.
    const limit = await env.PRODUCT_USAGE_RATE_LIMITER.limit({ key: request.headers.get('cf-connecting-ip') ?? 'unknown' });
    if (!limit.success) return answer(429);
    const reader = request.body?.getReader();
    if (!reader) return answer(400);
    let bytes = 0;
    let raw = '';
    const decoder = new TextDecoder();
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 1024) { await reader.cancel(); return answer(413); }
      raw += decoder.decode(part.value, { stream: true });
    }
    let value: unknown;
    try { value = JSON.parse(raw + decoder.decode()); } catch { return answer(400); }
    if (!validBatch(value)) return answer(400);
    return answer(await recordBrowserUsage(env.PRODUCT_USAGE_DB, scope, value) ? 204 : 429);
  } catch {
    // Fail closed; the browser closes its daily sender on any failed batch.
    return answer(503);
  }
}

export async function recordBrowserUsage(db: D1Database, scope: Scope, b: BrowserBatch): Promise<boolean> {
  if (!validBatch(b) || (scope !== 'production' && scope !== 'preview')) return false;
  const cutoff = new Date(Date.parse(`${b.day}T00:00:00Z`) - 30 * 86400000).toISOString().slice(0, 10);
  const visitor = b.visitor.toLowerCase();
  const batchLimit = scope === 'production' ? 3000 : 75;
  const identityLimit = scope === 'production' ? 1000 : 50;
  const f = b.flags;
  const results = await db.batch<{ accepted?: number }>([
    db.prepare('INSERT OR IGNORE INTO usage_control(scope,started) VALUES(?,?)').bind(scope, b.day),
    db.prepare('DELETE FROM usage_day WHERE scope=? AND day<?').bind(scope, cutoff),
    db.prepare('INSERT OR IGNORE INTO usage_day(scope,day,partial) SELECT ?,?,started=? FROM usage_control WHERE scope=?')
      .bind(scope, b.day, b.day, scope),
    db.prepare(`UPDATE usage_day SET capped=1 WHERE scope=? AND day=? AND capped=0
      AND identities>=? AND NOT EXISTS(SELECT 1 FROM usage_browser WHERE scope=? AND day=? AND visitor=?)`)
      .bind(scope, b.day, identityLimit, scope, b.day, visitor),
    db.prepare(`INSERT INTO usage_browser(scope,day,visitor,exposed,attempted,succeeded,failed,engaged,limited)
      SELECT ?,?,?,?,?,?,?,?,? FROM usage_day WHERE scope=? AND day=? AND capped=0 AND batches<?
      AND (identities<? OR EXISTS(SELECT 1 FROM usage_browser WHERE scope=? AND day=? AND visitor=?))
      ON CONFLICT(scope,day,visitor) DO UPDATE SET
        exposed=exposed|excluded.exposed, attempted=attempted|excluded.attempted,
        succeeded=succeeded|excluded.succeeded, failed=failed|excluded.failed,
        engaged=engaged|excluded.engaged, limited=limited|excluded.limited
      RETURNING 1 AS accepted`)
      .bind(scope, b.day, visitor, f.exposed | f.attempted | f.succeeded | f.failed,
        f.attempted | f.succeeded | f.failed, f.succeeded, f.failed,
        Number(f.engaged || f.succeeded > 0), Number(b.limited), scope, b.day,
        batchLimit, identityLimit, scope, b.day, visitor),
  ]);
  return results.at(-1)?.results[0]?.accepted === 1;
}

/** One bounded aggregate; daily IDs stay inside D1 and never reach the dashboard. */
export async function readBrowserUsage(db: D1Database, scope: Scope, today: string): Promise<UsageSnapshot> {
  const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - 30 * 86400000).toISOString().slice(0, 10);
  const columns = Array.from({ length: 7 }, (_, i) => ['exposed', 'attempted', 'succeeded', 'failed'].map(
    (phase) => `coalesce(sum((u.${phase} & ${1 << i}) > 0),0) AS ${phase}${i}`,
  )).flat().join(',');
  const result = await db.batch<Record<string, string | number | null>>([
    db.prepare('SELECT started FROM usage_control WHERE scope=?').bind(scope),
    db.prepare(`SELECT l.day,l.batches,l.identities AS visitors,(l.capped OR l.partial) AS partial,
      coalesce(sum(u.engaged),0) AS browsers,${columns}
      FROM usage_day l LEFT JOIN usage_browser u ON u.scope=l.scope AND u.day=l.day
      WHERE l.scope=? AND l.day BETWEEN ? AND ? GROUP BY l.scope,l.day ORDER BY l.day LIMIT 31`)
      .bind(scope, cutoff, today),
  ]);
  return {
    ...emptySnapshot('ready', scope), identityMode: 'browser', today,
    trackingSince: result[0]?.results[0]?.started as string | undefined ?? null,
    days: (result[1]?.results ?? []).map((r) => ({
      date: String(r.day), accounts: null, browsers: Number(r.browsers), visitors: Number(r.visitors),
      batches: Number(r.batches), partial: Boolean(r.partial),
      features: Array.from({ length: 7 }, (_, i) => ({
        exposed: Number(r[`exposed${i}`]), attempted: Number(r[`attempted${i}`]),
        succeeded: Number(r[`succeeded${i}`]), failed: Number(r[`failed${i}`]),
      })),
    })),
  };
}
