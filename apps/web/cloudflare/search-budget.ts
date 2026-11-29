/**
 * Rows-read ledger for search on the D1 backend (docs/runbook-cloudflare-budget.md,
 * "Search rows-read guard"). A single broad search costs 1–5M D1 rows, so this
 * bounds how many searches run, not what each one costs.
 *
 * Runs inside the response-cache origin callback, so cache HITs never reach it.
 * On PostgreSQL every request passes straight through. On D1 a search request
 * (or a category-index fill, or a /category render) must reserve rows in a
 * separate small ledger database before it reaches APP_DB; the reservation is
 * settled at the exact `meta.rows_read` the request's native context metered
 * once its body ends. Refusals are static responses: no OpenNext call and no
 * APP_DB read. The data layer refuses any search or category statement this
 * module did not admit (`assertNativeSearchAdmitted`), so an unclassified
 * caller fails closed.
 */
import type { D1Database } from '@cloudflare/workers-types';
import type { NativeSearchAdmission, NativeUsage, NativeUsageSettled } from '../lib/db/native-web-context';
import { legacyStreamsRedirect } from '../lib/public-paths';
import { pageSearchQuery } from '../lib/search/page-query';
import { isSearchTab } from '../lib/search/tabs';

export type SearchClass = 'page-all' | 'page-tab' | 'suggest' | 'suggest-short' | 'palette' | 'palette-short' | 'index' | 'category';
type Surface = 'html' | 'json';
interface ClassSpec { reserve: number; floor: number; ladderPct: number; surface: Surface }
/** Reservations come from measured single samples (plan §8); floors keep a
 * cheap request from being free. Typeahead stops at 60% of the global windows. */
export const SEARCH_CLASSES: Readonly<Record<SearchClass, Readonly<ClassSpec>>> = {
  'page-all': { reserve: 6_000_000, floor: 500_000, ladderPct: 100, surface: 'html' },
  'page-tab': { reserve: 3_000_000, floor: 500_000, ladderPct: 100, surface: 'html' },
  suggest: { reserve: 2_500_000, floor: 50_000, ladderPct: 60, surface: 'json' },
  'suggest-short': { reserve: 3_000_000, floor: 50_000, ladderPct: 60, surface: 'json' },
  palette: { reserve: 1_500_000, floor: 50_000, ladderPct: 100, surface: 'json' },
  'palette-short': { reserve: 3_000_000, floor: 50_000, ladderPct: 60, surface: 'json' },
  index: { reserve: 150_000, floor: 50_000, ladderPct: 100, surface: 'json' },
  // The category directory: 128–255K rows on a cold render (D1 rehearsal).
  category: { reserve: 300_000, floor: 50_000, ladderPct: 100, surface: 'html' },
};
export type SearchClassification =
  | { kind: 'exempt' }
  | { kind: 'reject'; status: 400; surface: Surface; body: unknown }
  | ({ kind: 'search'; cls: SearchClass } & ClassSpec);

const EXEMPT = { kind: 'exempt' } as const;
// No trailing slash: OpenNext answers /search/ with a 308 to /search before
// any render, so admitting it would spend a limiter token and the page floor.
const PAGE = /^\/(?!api\/)(?:[^/]+\/)?search$/;
// Any single prefix can reach app/[locale]/category; like PAGE, no trailing
// slash, which OpenNext 308s before middleware.
const CATEGORY = /^\/(?:[^/]+\/)?category$/;
const MAX_API_QUERY_POINTS = 64;
const search = (cls: SearchClass): SearchClassification => ({ kind: 'search', cls, ...SEARCH_CLASSES[cls] });
// What Next reads as a fetch server action (any next-action value on a POST).
// The client posts every action to the page the viewer is on, and Next renders
// that page after an action only when the action revalidates.
const isServerAction = (request: Request) => request.method === 'POST' && request.headers.get('next-action') !== null;

/**
 * Pure: path, q and tab, plus the server-action header on the pages and the
 * two prefetch headers on /category. The page q is parsed exactly as page.tsx
 * does; the API q exactly as the routes do (first value, trimmed). Any method.
 */
export function classifySearchRequest(request: Request): SearchClassification {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === '/api/search' || path === '/api/command-palette/search') {
    const palette = path !== '/api/search';
    const q = (url.searchParams.get('q') ?? '').trim();
    if (!q) return EXEMPT;
    const points = [...q].length;
    if (q.includes('\u0000') || points > MAX_API_QUERY_POINTS) {
      const error = q.includes('\u0000') ? 'invalid_query' : 'query_too_long';
      return { kind: 'reject', status: 400, surface: 'json', body: palette ? { channels: [], streams: [], error } : { streams: [], error } };
    }
    const short = points < 3;
    return search(palette ? (short ? 'palette-short' : 'palette') : (short ? 'suggest-short' : 'suggest'));
  }
  if (PAGE.test(path)) {
    // Exempt: a re-render after a revalidating action is refused its search
    // statements in the exempt scope (assertNativeSearchAdmitted).
    if (isServerAction(request)) return EXEMPT;
    const q = pageSearchQuery(url.searchParams.get('q'));
    if (!q) return EXEMPT;
    if (q.includes('\u0000')) return { kind: 'reject', status: 400, surface: 'html', body: REJECT_HTML };
    const tab = url.searchParams.get('tab');
    return search(isSearchTab(tab) && tab !== 'all' ? 'page-tab' : 'page-all');
  }
  if (path === '/api/categories/index') return search('index');
  if (CATEGORY.test(path)) {
    // Next renders an auto prefetch (these exact values) only down to
    // app/[locale]/loading.tsx, middleware 308s a non-empty ?game= to
    // /streams, and an action renders the page only if it revalidates. When
    // one does reach the page, the category store refuses its reads in the
    // exempt scope.
    const headers = request.headers;
    if (isServerAction(request)) return EXEMPT;
    if (headers.get('rsc') === '1' && headers.get('next-router-prefetch') === '1') return EXEMPT;
    if (legacyStreamsRedirect(path, url.searchParams)) return EXEMPT;
    return search('category');
  }
  return EXEMPT;
}

function ipv4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return null;
  return parts.map(Number);
}
function ipv6(text: string): number[] | null {
  let s = text.toLowerCase();
  const embedded = s.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (embedded) {
    const v4 = ipv4(embedded[2]!);
    if (!v4) return null;
    s = `${embedded[1]}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (h: string) => (h === '' ? [] : h.split(':'));
  const head = parse(halves[0]!), tail = halves.length === 2 ? parse(halves[1]!) : [];
  if (halves.length === 1 ? head.length !== 8 : head.length + tail.length > 7) return null;
  const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/** IPv4 as is; IPv6 cut to its /64 (IPv4-mapped addresses become IPv4); anything else 'unknown'. */
export function ipPrefix(ip: string | null | undefined): string {
  const value = ip?.trim();
  if (!value) return 'unknown';
  const v4 = ipv4(value);
  if (v4) return v4.join('.');
  const g = ipv6(value);
  if (!g) return 'unknown';
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255].join('.');
  return `${g.slice(0, 4).map((n) => n.toString(16)).join(':')}::/64`;
}

const encoder = new TextEncoder();
const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
let hmacKey: { secret: string; key: Promise<CryptoKey> } | undefined;

/**
 * The client's daily bucket: HMAC-SHA-256(SEARCH_BUDGET_KEY, "YYYY-MM-DD|prefix")
 * cut to 32 hex, from Cloudflare's `cf-connecting-ip` only (the Worker cleans the
 * forwarding headers, and a client cannot set this one). There is no key, and
 * no search, without the secret: the request flow refuses a missing or empty
 * one as invalid configuration before it gets here.
 */
export async function clientKey(request: Request, env: { SEARCH_BUDGET_KEY?: string }, nowMs: number): Promise<string> {
  const secret = env.SEARCH_BUDGET_KEY;
  if (typeof secret !== 'string' || !secret) throw new Error('SEARCH_BUDGET_KEY is missing');
  if (hmacKey?.secret !== secret) {
    hmacKey = { secret, key: crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']) };
  }
  const message = `${utcDate(nowMs)}|${ipPrefix(request.headers.get('cf-connecting-ip'))}`;
  let key: CryptoKey;
  try {
    key = await hmacKey.key;
  } catch (error) {
    hmacKey = undefined;
    throw error;
  }
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
  return Array.from(mac.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Requests are rebuilt so the application sees Cloudflare's address as
 * `x-real-ip` and never a client-supplied `x-vercel-forwarded-for`. */
export function cleanIpHeaders(request: Request): Request {
  const ip = request.headers.get('cf-connecting-ip');
  if (!ip || (!request.headers.has('x-vercel-forwarded-for') && request.headers.get('x-real-ip') === ip)) return request;
  const headers = new Headers(request.headers);
  headers.set('x-real-ip', ip);
  headers.delete('x-vercel-forwarded-for');
  return new Request(request, { headers });
}

export interface SearchBudgetCaps { day: number; hour: number; client: number; inflight: number }
const positive = (value: unknown) => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
/** Positive safe integers with client <= day, hour <= day and in-flight <= hour; otherwise null. */
export function searchBudgetCaps(env: Record<string, unknown>): SearchBudgetCaps | null {
  const day = positive(env.SEARCH_BUDGET_DAY_ROWS), hour = positive(env.SEARCH_BUDGET_HOUR_ROWS);
  const client = positive(env.SEARCH_BUDGET_CLIENT_DAY_ROWS), inflight = positive(env.SEARCH_BUDGET_INFLIGHT_ROWS);
  if (!day || !hour || !client || !inflight || client > day || hour > day || inflight > hour) return null;
  return { day, hour, client, inflight };
}
export function ladderLimits(caps: SearchBudgetCaps, pct: number): { day: number; hour: number } {
  return { day: Math.floor((caps.day * pct) / 100), hour: Math.floor((caps.hour * pct) / 100) };
}

/** Exact rows above the floor when every statement reported; otherwise at least the reservation. */
export function chargeFor(reserve: number, floor: number, usage: NativeUsage | undefined): { charge: number; actual: number } {
  if (!usage) return { charge: reserve, actual: 0 };
  const actual = usage.rowsRead;
  const complete = usage.pending === 0 && usage.unknown === 0;
  return { charge: Math.max(actual, complete ? floor : reserve), actual };
}

const BUSY_HTML = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>VspoDex</title><style>body{font:16px/1.6 system-ui,sans-serif;margin:0 auto;max-width:40rem;padding:2rem 1rem;color:#222;background:#fff}@media(prefers-color-scheme:dark){body{color:#eee;background:#111}a{color:#9cf}}h1{font-size:1.1rem;margin:0}section{margin:0 0 1rem}p{margin:.2rem 0}form{display:flex;gap:.5rem;margin:1.5rem 0}input{flex:1;min-width:0;font:inherit;padding:.4rem}nav a{margin-right:1rem}</style></head><body>
<section lang="ja"><h1>現在、検索が混み合っています</h1><p>しばらくしてから再度お試しください。</p></section>
<section lang="en"><h1>Search is busy right now</h1><p>Please try again in a little while.</p></section>
<section lang="zh-Hant"><h1>搜尋目前忙碌中</h1><p>請稍後再試。</p></section>
<section lang="zh-Hans"><h1>搜索目前繁忙</h1><p>请稍后再试。</p></section>
<form action="/search" method="get"><input name="q" maxlength="100" aria-label="Search"><button>検索 / Search</button></form>
<nav><a href="/channels">Channels</a><a href="/streams">Streams</a><a href="/clips">Clips</a></nav></body></html>`;
const CATEGORY_BUSY_HTML = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>VspoDex</title><style>body{font:16px/1.6 system-ui,sans-serif;margin:0 auto;max-width:40rem;padding:2rem 1rem;color:#222;background:#fff}@media(prefers-color-scheme:dark){body{color:#eee;background:#111}a{color:#9cf}}h1{font-size:1.1rem;margin:0}section{margin:0 0 1rem}p{margin:.2rem 0}nav{margin:1.5rem 0}nav a{margin-right:1rem}</style></head><body>
<section lang="ja"><h1>現在、カテゴリ一覧が混み合っています</h1><p>しばらくしてから再度お試しください。</p></section>
<section lang="en"><h1>The category directory is busy right now</h1><p>Please try again in a little while.</p></section>
<section lang="zh-Hant"><h1>分類目錄目前忙碌中</h1><p>請稍後再試。</p></section>
<section lang="zh-Hans"><h1>分类目录目前繁忙</h1><p>请稍后再试。</p></section>
<nav><a href="/streams">Streams</a><a href="/channels">Channels</a><a href="/clips">Clips</a></nav></body></html>`;
const REJECT_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>VspoDex</title></head><body><p>Invalid search query.</p><p><a href="/search">Search</a></p></body></html>`;

/** Static refusal: an HTML page for the search page and the category directory,
 * the route's JSON shape for the APIs. */
export function staticBusy(cls: SearchClass, status: 429 | 503, retryAfterSeconds: number): Response {
  const headers: Record<string, string> = { 'cache-control': 'no-store', 'retry-after': String(retryAfterSeconds), 'x-robots-tag': 'noindex' };
  if (SEARCH_CLASSES[cls].surface === 'html') {
    return new Response(cls === 'category' ? CATEGORY_BUSY_HTML : BUSY_HTML,
      { status, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } });
  }
  const body = cls === 'index' ? { games: [], error: 'busy' }
    : cls.startsWith('palette') ? { channels: [], streams: [], error: 'busy' } : { streams: [], error: 'busy' };
  return Response.json(body, { status, headers });
}
function rejectResponse(c: Extract<SearchClassification, { kind: 'reject' }>): Response {
  const headers = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' };
  return c.surface === 'html'
    ? new Response(String(c.body), { status: c.status, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } })
    : Response.json(c.body, { status: c.status, headers });
}

// ─── Ledger ──────────────────────────────────────────────────────────────────
// Each step is one D1 batch, which D1 runs as one transaction. Numbered
// parameters are bound per statement. No statement scans a window range except
// the daily prune. The in-flight sum and stale-ticket reclaim read only the
// ticket table, which holds outstanding requests alone: the in-flight cap keeps
// it to at most cap / 150K (the smallest reservation) rows.

type LedgerDb = Pick<D1Database, 'prepare' | 'batch'>;
const used = (win: string, client: string) =>
  `(SELECT coalesce(sum(charged+reserved),0) FROM search_budget_window WHERE win=${win} AND client=${client})`;
/** Every outstanding reservation, whatever its day or hour: a ticket stamped
 * 23:59:59 is still in flight at 00:00:01. */
const IN_FLIGHT = '(SELECT coalesce(sum(reserved),0) FROM search_budget_ticket)';
const RECLAIM = `UPDATE search_budget_window SET reserved=max(0,reserved-t.r),charged=charged+t.r FROM (SELECT win,client,sum(reserved) r FROM (
  SELECT day win,'' client,reserved FROM search_budget_ticket WHERE created_ms<?1
  UNION ALL SELECT hour,'',reserved FROM search_budget_ticket WHERE created_ms<?1
  UNION ALL SELECT day,client,reserved FROM search_budget_ticket WHERE created_ms<?1 AND client<>'') GROUP BY win,client) t
  WHERE search_budget_window.win=t.win AND search_budget_window.client=t.client`;
const RECLAIM_DELETE = 'DELETE FROM search_budget_ticket WHERE created_ms<?1';
const TICKET = `INSERT INTO search_budget_ticket(id,day,hour,client,reserved,created_ms) SELECT ?1,?2,?3,?4,?5,?6
  WHERE ${used('?2', "''")}+?5<=?7 AND ${used('?3', "''")}+?5<=?8
  AND ${IN_FLIGHT}+?5<=?9
  AND (?4='' OR ${used('?2', '?4')}+?5<=?10)`;
const COUNT = `INSERT INTO search_budget_window(win,client,reserved,admitted)
  SELECT day,'',reserved,1 FROM search_budget_ticket WHERE id=?1
  UNION ALL SELECT hour,'',reserved,1 FROM search_budget_ticket WHERE id=?1
  UNION ALL SELECT day,client,reserved,1 FROM search_budget_ticket WHERE id=?1 AND client<>''
  ON CONFLICT(win,client) DO UPDATE SET reserved=reserved+excluded.reserved,admitted=admitted+1`;
// Charged and reserved apart, so a refusal can tell a spent window from one
// that pending reservations hold.
const STATE = `SELECT EXISTS(SELECT 1 FROM search_budget_ticket WHERE id=?1) admitted,
  coalesce(d.charged,0) day_charged,coalesce(d.reserved,0) day_reserved,
  coalesce(h.charged,0) hour_charged,coalesce(h.reserved,0) hour_reserved,
  coalesce(c.charged,0) client_charged,coalesce(c.reserved,0) client_reserved,${IN_FLIGHT} inflight
  FROM (SELECT 1) one
  LEFT JOIN search_budget_window d ON d.win=?2 AND d.client=''
  LEFT JOIN search_budget_window h ON h.win=?3 AND h.client=''
  LEFT JOIN search_budget_window c ON ?4<>'' AND c.win=?2 AND c.client=?4`;
const settleWindow = (win: 'day' | 'hour', client: boolean) => `UPDATE search_budget_window
  SET reserved=max(0,reserved-(SELECT reserved FROM search_budget_ticket WHERE id=?1)),charged=charged+?2,actual=actual+?3
  WHERE win=(SELECT ${win} FROM search_budget_ticket WHERE id=?1)
  AND client=${client ? "(SELECT client FROM search_budget_ticket WHERE id=?1 AND client<>'')" : "''"}`;
const SETTLE = [settleWindow('day', false), settleWindow('hour', false), settleWindow('day', true)];
const SETTLE_DELETE = 'DELETE FROM search_budget_ticket WHERE id=?1';
const LEVEL = 'CASE WHEN charged*100>=?2*100 THEN 100 WHEN charged*100>=?2*80 THEN 80 WHEN charged*100>=?2*50 THEN 50 ELSE 0 END';
const ALERT = `UPDATE search_budget_window SET alerted=${LEVEL} WHERE win=?1 AND client='' AND alerted<${LEVEL} RETURNING alerted`;
const DENIAL = `INSERT INTO search_budget_window(win,client,alerted) VALUES(?1,'',1)
  ON CONFLICT(win,client) DO UPDATE SET alerted=1 WHERE alerted<1 RETURNING alerted`;
const PRUNE = `DELETE FROM search_budget_window WHERE (win>='d' AND win<?1) OR (win>='h' AND win<?2)`;

type Receipt = { results?: unknown[]; meta?: { rows_read?: number; rows_written?: number } };
const totals = (receipts: Receipt[]) => ({
  rowsRead: receipts.reduce((n, r) => n + (r.meta?.rows_read ?? 0), 0),
  rowsWritten: receipts.reduce((n, r) => n + (r.meta?.rows_written ?? 0), 0),
});

export interface AdmitInput {
  /** `client` '' skips the client window; the request flow always passes a key. */
  id: string; day: string; hour: string; client: string; reserve: number;
  dayLimit: number; hourLimit: number; inflight: number; clientCap: number;
  now: number; reclaimBefore: number | null;
}
export interface AdmitResult {
  admitted: boolean;
  /** Room in each window counting pending reservations: what admission requires. */
  dayOk: boolean; hourOk: boolean; inflightOk: boolean; clientOk: boolean;
  /** No room even from the charged rows alone: the window is spent until it
   * resets. A refusal with none of these set is contention with pending
   * reservations, which clears as running requests settle. */
  daySpent: boolean; hourSpent: boolean; clientSpent: boolean;
  rowsRead: number; rowsWritten: number;
}
/** Creates the ticket only if every window has room, then counts it. */
export async function admitTicket(db: LedgerDb, i: AdmitInput): Promise<AdmitResult> {
  const statements = [
    ...(i.reclaimBefore === null ? [] : [db.prepare(RECLAIM).bind(i.reclaimBefore), db.prepare(RECLAIM_DELETE).bind(i.reclaimBefore)]),
    db.prepare(TICKET).bind(i.id, i.day, i.hour, i.client, i.reserve, i.now, i.dayLimit, i.hourLimit, i.inflight, i.clientCap),
    db.prepare(COUNT).bind(i.id),
    db.prepare(STATE).bind(i.id, i.day, i.hour, i.client),
  ];
  const receipts = (await db.batch(statements)) as Receipt[];
  const state = receipts.at(-1)?.results?.[0] as Record<string, number> | undefined;
  if (!state) throw new Error('Invalid search budget receipt');
  const admitted = state.admitted === 1;
  const room = (charged: number, reserved: number, limit: number) => ({
    ok: admitted || charged + reserved + i.reserve <= limit,
    spent: !admitted && charged + i.reserve > limit,
  });
  const day = room(state.day_charged!, state.day_reserved!, i.dayLimit);
  const hour = room(state.hour_charged!, state.hour_reserved!, i.hourLimit);
  const client = i.client === '' ? { ok: true, spent: false } : room(state.client_charged!, state.client_reserved!, i.clientCap);
  return {
    admitted,
    dayOk: day.ok, hourOk: hour.ok, inflightOk: admitted || state.inflight! + i.reserve <= i.inflight, clientOk: client.ok,
    daySpent: day.spent, hourSpent: hour.spent, clientSpent: client.spent,
    ...totals(receipts),
  };
}

/** Idempotent: the ticket is deleted, so a repeated settle changes nothing.
 * The day row's alert level moves by compare-and-swap; only the winner sees it. */
export async function settleTicket(db: LedgerDb, s: { id: string; day: string; charge: number; actual: number; dayCap: number }):
  Promise<{ alert: number | null; rowsRead: number; rowsWritten: number }> {
  const receipts = (await db.batch([
    ...SETTLE.map((sql) => db.prepare(sql).bind(s.id, s.charge, s.actual)),
    db.prepare(SETTLE_DELETE).bind(s.id),
    db.prepare(ALERT).bind(s.day, s.dayCap),
  ])) as Receipt[];
  const row = receipts.at(-1)?.results?.[0] as { alerted?: number } | undefined;
  return { alert: row?.alerted ?? null, ...totals(receipts) };
}

/** The first denial of an hour that finds a global window spent, across all isolates. */
export async function alertDenial(db: LedgerDb, hour: string): Promise<{ alerted: boolean }> {
  const result = await db.prepare(DENIAL).bind(hour).all();
  return { alerted: (result.results?.length ?? 0) > 0 };
}

/** Windows older than two UTC days. Tickets are reclaimed separately. */
export async function pruneWindows(db: LedgerDb, nowMs: number): Promise<void> {
  const cut = utcDate(nowMs - 2 * 86_400_000);
  await db.prepare(PRUNE).bind(`d${cut}`, `h${cut}T00`).run();
}

// ─── Request flow ────────────────────────────────────────────────────────────

interface Limiter { limit(options: { key: string }): Promise<{ success: boolean }> }
export interface SearchBudgetEnv {
  APP_DATABASE_BACKEND?: string;
  SEARCH_BUDGET_DB?: LedgerDb;
  SEARCH_PAGE_LIMITER?: Limiter;
  SEARCH_TYPEAHEAD_LIMITER?: Limiter;
  SEARCH_BUDGET_DAY_ROWS?: string;
  SEARCH_BUDGET_HOUR_ROWS?: string;
  SEARCH_BUDGET_CLIENT_DAY_ROWS?: string;
  SEARCH_BUDGET_INFLIGHT_ROWS?: string;
  SEARCH_BUDGET_KEY?: string;
}
/** What withWebBackend receives: the admission for the native context, and for
 * an admitted search the callback that settles its ticket (called once). */
export interface WebSearchAdmission {
  search: NativeSearchAdmission;
  settle?: (usage: NativeUsage | undefined, settled?: NativeUsageSettled) => void;
}
interface ExecutionContextLike { waitUntil(promise: Promise<unknown>): void }

const EXEMPT_ADMISSION: WebSearchAdmission = Object.freeze({ search: Object.freeze({ state: 'exempt', ceilingRows: 0, retryAfterSeconds: 60 }) });
const RECLAIM_EVERY_MS = 60_000;
const TICKET_TTL_MS = 600_000;
const GLOBAL_MEMO_MS = 30_000;
const CLIENT_MEMO_MS = 60_000;
const CONTENTION_MEMO_MS = 5_000;
const MEMO_LIMIT = 1000;
const LOG_EVERY_MS = 60_000;
const nextMidnight = (ms: number) => ms - (ms % 86_400_000) + 86_400_000;
const nextHour = (ms: number) => ms - (ms % 3_600_000) + 3_600_000;
const seconds = (until: number, now: number) => Math.max(1, Math.ceil((until - now) / 1000));

/**
 * One instance per isolate (the default export below). `now` and
 * `settleWaitMs` exist for tests.
 */
export function createSearchBudget(options: { now?: () => number; settleWaitMs?: number } = {}) {
  const now = options.now ?? Date.now;
  const settleWaitMs = options.settleWaitMs ?? 25_000;
  const memo = new Map<string, { until: number; retryAt: number }>();
  let lastReclaim = -Infinity, prunedDay = '', alertedHour = '', configLogged = false, ledgerLoggedAt = -Infinity;

  // A memo never outlives the window that refused: a denial at 12:59:59 is
  // not repeated from memory at 13:00:01, when the hour has reset.
  const remember = (key: string, until: number, retryAt: number, t: number) => {
    if (memo.size >= MEMO_LIMIT) for (const [k, v] of memo) if (v.until <= t) memo.delete(k);
    if (memo.size >= MEMO_LIMIT) memo.delete(memo.keys().next().value!);
    memo.set(key, { until: Math.min(until, retryAt), retryAt });
  };
  const recalled = (key: string, t: number) => {
    const hit = memo.get(key);
    if (!hit) return undefined;
    if (hit.until > t) return hit;
    memo.delete(key);
    return undefined;
  };
  const failed = (what: string, error: unknown, t: number) => {
    if (t - ledgerLoggedAt < LOG_EVERY_MS) return;
    ledgerLoggedAt = t;
    console.error(`[search-budget] ${what}`, error instanceof Error ? error.message : String(error));
  };
  const ledgerFailed = (error: unknown, t: number) => failed('ledger unavailable: search is refused', error, t);

  return async function withSearchBudget(request: Request, env: SearchBudgetEnv, ctx: ExecutionContextLike,
    run: (admission?: WebSearchAdmission) => Promise<Response>): Promise<Response> {
    if ((env.APP_DATABASE_BACKEND || 'postgres') !== 'd1') return run();
    const c = classifySearchRequest(request);
    if (c.kind === 'exempt') return run(EXEMPT_ADMISSION);
    if (c.kind === 'reject') return rejectResponse(c);

    const t = now();
    const limiter = c.surface === 'html' ? env.SEARCH_PAGE_LIMITER : env.SEARCH_TYPEAHEAD_LIMITER;
    if (limiter && typeof limiter.limit === 'function') {
      try {
        if (!(await limiter.limit({ key: ipPrefix(request.headers.get('cf-connecting-ip')) })).success) return staticBusy(c.cls, 429, 60);
      } catch (error) {
        // A fairness layer, not the cost limit: the ledger below still applies.
        failed('rate limiter unavailable', error, t);
      }
    }
    const caps = searchBudgetCaps(env as Record<string, unknown>);
    const db = env.SEARCH_BUDGET_DB;
    if (!caps || !db || typeof db.prepare !== 'function' || typeof db.batch !== 'function' || !limiter || typeof limiter.limit !== 'function'
      || typeof env.SEARCH_BUDGET_KEY !== 'string' || !env.SEARCH_BUDGET_KEY) {
      if (!configLogged) {
        configLogged = true;
        console.error('[search-budget] configuration invalid: SEARCH_BUDGET_DB, SEARCH_BUDGET_KEY, limiters and cap vars are required on D1; search is refused');
      }
      return staticBusy(c.cls, 503, 60);
    }

    const global = recalled(`class:${c.cls}`, t);
    if (global) return staticBusy(c.cls, 503, seconds(global.retryAt, t));
    let client: string;
    try {
      client = await clientKey(request, env, t);
    } catch (error) {
      failed('client key unavailable: search is refused', error, t);
      return staticBusy(c.cls, 503, 60);
    }
    const own = recalled(`client:${client}`, t) ?? recalled(`client:${client}|${c.cls}`, t);
    if (own) return staticBusy(c.cls, 503, seconds(own.retryAt, t));

    const iso = new Date(t).toISOString();
    const day = `d${iso.slice(0, 10)}`, hour = `h${iso.slice(0, 13)}`;
    const limits = ladderLimits(caps, c.ladderPct);
    const reclaim = t - lastReclaim >= RECLAIM_EVERY_MS;
    if (reclaim) lastReclaim = t;
    const id = crypto.randomUUID();
    let result: AdmitResult;
    try {
      result = await admitTicket(db, {
        id, day, hour, client, reserve: c.reserve, dayLimit: limits.day, hourLimit: limits.hour,
        inflight: caps.inflight, clientCap: caps.client, now: t, reclaimBefore: reclaim ? t - TICKET_TTL_MS : null,
      });
    } catch (error) {
      if (reclaim) lastReclaim = -Infinity;
      ledgerFailed(error, t);
      return staticBusy(c.cls, 503, 60);
    }
    if (prunedDay !== day) {
      prunedDay = day;
      ctx.waitUntil(pruneWindows(db, t).catch((error) => ledgerFailed(error, t)));
    }

    if (!result.admitted) {
      // Precedence: a day or hour window spent by charged rows (at this
      // class's ladder), then the client's spent window. Otherwise pending
      // reservations are the reason (in flight, or a window they hold), which
      // clears as soon as running requests settle: a short retry, no alert.
      let retryAt: number;
      if (result.daySpent || result.hourSpent) {
        retryAt = result.daySpent ? nextMidnight(t) : nextHour(t);
        remember(`class:${c.cls}`, t + GLOBAL_MEMO_MS, retryAt, t);
        // Only a full-budget class proves searches are refused; typeahead
        // stopping at its ladder is by design and must not use up the alert.
        if (c.ladderPct === 100 && alertedHour !== hour) {
          alertedHour = hour;
          const spentWindow = result.daySpent ? 'day' : 'hour';
          ctx.waitUntil(alertDenial(db, hour).then((r) => {
            if (r.alerted) console.error('[search-budget] global search budget exhausted: searches are refused', JSON.stringify({ window: spentWindow, class: c.cls }));
          }).catch((error) => ledgerFailed(error, t)));
        }
      } else if (result.clientSpent) {
        retryAt = nextMidnight(t);
        remember(`client:${client}`, t + CLIENT_MEMO_MS, retryAt, t);
      } else {
        retryAt = t + CONTENTION_MEMO_MS;
        // When only this client's own reservations are in the way, its smaller
        // classes and its neighbours may still fit.
        const ownOnly = result.dayOk && result.hourOk && result.inflightOk;
        remember(ownOnly ? `client:${client}|${c.cls}` : `class:${c.cls}`, retryAt, retryAt, t);
      }
      return staticBusy(c.cls, 503, seconds(retryAt, t));
    }

    let finish!: (end: { usage: NativeUsage | undefined; settled?: NativeUsageSettled }) => void;
    const ended = new Promise<{ usage: NativeUsage | undefined; settled?: NativeUsageSettled }>((resolve) => { finish = resolve; });
    let settledOnce = false;
    const settle = (usage: NativeUsage | undefined, settled?: NativeUsageSettled) => {
      if (settledOnce) return;
      settledOnce = true;
      finish({ usage, settled });
    };
    ctx.waitUntil(ended.then(async ({ usage, settled }) => {
      const final = settled ? await settled(settleWaitMs) : usage;
      const { charge, actual } = chargeFor(c.reserve, c.floor, final);
      console.log(JSON.stringify({ event: 'search-budget', class: c.cls, reserve: c.reserve, charge, actual,
        statements: final?.statements ?? 0, pending: final?.pending ?? 0, unknown: final?.unknown ?? 0 }));
      if (actual > 2 * c.reserve) console.error('[search-budget] a request read more than twice its reservation', JSON.stringify({ class: c.cls, reserve: c.reserve, actual }));
      const settledTicket = await settleTicket(db, { id, day, charge, actual, dayCap: caps.day });
      if (settledTicket.alert !== null) console.error(`[search-budget] daily search budget reached ${settledTicket.alert}%`);
    }).catch((error) => ledgerFailed(error, now())));

    try {
      return await run({ search: { state: 'admitted', ceilingRows: 2 * c.reserve, retryAfterSeconds: 60 }, settle });
    } catch (error) {
      settle(undefined);
      throw error;
    }
  };
}

export const withSearchBudget = createSearchBudget();
