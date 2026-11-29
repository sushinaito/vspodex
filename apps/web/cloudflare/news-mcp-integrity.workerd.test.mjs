// @vitest-environment node
// Publication integrity and read bounds for the news writer and feed, against
// a real local D1 (Miniflare) with migrations/news/0001.sql. Failure modes:
//  - a source claimed by a concurrent publish  → the losing write rolls back (budget too) and merges on retry
//  - sources already owned by two items         → refused, nothing written
//  - a partial update that inverts the dates    → refused; an explicit clear removes a field
//  - a follow-up after 30 days                  → may cite the item's first post; a new post that old is refused
//  - an exhausted write budget                  → no X verification calls at all
//  - the roster is unavailable                  → publish fails retriably; withdraw and context still work
//  - an oversized body without Content-Length   → 413 without reading it all
//  - a body that never ends                     → 408 at the deadline, nothing of it executed
//  - two withdrawals of one item at once         → one state change and one withdrawal charge
//  - concurrent updates to one existing item    → the loser re-reads and re-merges (clears survive,
//                                                  activity time never regresses) or is refused (cap,
//                                                  withdrawn), never committing stale state
//  - 60 newer posts / long expired history      → an imminent older deadline stays; rows read stay bounded
//  - the store refuses a lookup                  → the warning names the status; an identical re-send reads
//                                                  the page again only after 1 h, 2 h, 4 h, never after four
//                                                  failures in a row or once the page answered, each read
//                                                  admitted and charged first, none once the store budget is
//                                                  spent, and one read for two concurrent re-sends
//  - the routine re-sends nothing on the page    → news_context lists the items whose image may be read again
//                                                  (image_retry; reads none once the store budget is spent), and
//                                                  news_retry_image reads one under the same rules, writing no
//                                                  image to an item that changed meanwhile
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newsMigrations } from './news-migrations.testlib.mjs';

const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire('miniflare');
const { build } = wranglerRequire('esbuild');

const TOKEN = 'i'.repeat(48);
const ORIGIN = 'https://staging.vspodex.app';
/** An X post ID created at `iso` (snowflake: milliseconds since the Twitter epoch, shifted 22 bits). */
const snow = (iso, seq) => String(((BigInt(Date.parse(iso)) - 1288834974657n) << 22n) + BigInt(seq));
const url = (id) => `https://x.com/Vspo77/status/${id}`;
const A = snow('2026-10-07T03:00:00Z', 1);
const B = snow('2026-10-08T01:00:00Z', 2);
const C = snow('2026-10-07T05:00:00Z', 3);
const D = snow('2026-10-07T06:00:00Z', 4);
const E = snow('2026-11-08T10:00:00Z', 5);
const F = snow('2026-10-01T00:00:00Z', 6);
const G = snow('2026-10-08T02:00:00Z', 7);
const H = snow('2026-10-08T03:00:00Z', 8);
const base = { kind: 'announcement', importance: 2, title: { en: 'Integrity test' }, summary: { en: 'first' } };

let mf;
let rpcId = 0;
const call = (body, { path = '/api/news/mcp', init = {} } = {}) => mf.dispatchFetch(`${ORIGIN}${path}`, {
  method: 'POST',
  body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
  ...init,
});
const tool = async (name, args, path) => {
  const response = await call({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }, { path });
  const reply = await response.json();
  return { isError: reply.result?.isError === true, value: JSON.parse(reply.result.content[0].text), rowsRead: Number(response.headers.get('x-rows-read') ?? NaN) };
};
const fixture = async (path, body) => (await mf.dispatchFetch(`${ORIGIN}/fixture/${path}`, { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body) })).json();
const feed = (db = 'NEWS_DB') => fixture(`feed?db=${db}`);
const sql = (db, statement, params = []) => fixture('sql', { db, sql: statement, params });

beforeAll(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      contents: `import { handleNewsMcp } from './news-mcp.ts';
        import { readNewsFeed } from '../lib/news/read.ts';
        import { LinkStatusError } from '../lib/news/link-image.ts';
        let clock = Date.parse('2026-10-08T13:00:00Z');
        // 'ok', or the HTTP status the store answers every lookup with; storeQueue answers the next lookups
        // first ('ok', 'none' for a page without an image, or a status), and duringLookup runs another call
        // while the next lookup waits for the store.
        let storeMode = 'ok';
        let storeQueue = [];
        let duringLookup = null;
        let authors = {};
        let oembedCalls = [];
        let rosterMode = 'ok';
        let hook = null;
        let nestedResults = [];
        let currentEnv = null;
        const metered = (db, counter) => ({
          prepare: (sql) => db.prepare(sql),
          async batch(statements) {
            const receipts = await db.batch(statements);
            for (const r of receipts) counter.rows += r.meta?.rows_read ?? 0;
            return receipts;
          },
        });
        const runNested = async (name, args) => {
          const body = JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'tools/call', params: { name, arguments: args } });
          const nested = await handleNewsMcp(new Request('${ORIGIN}/api/news/mcp', { method: 'POST', body,
            headers: { authorization: 'Bearer ' + currentEnv.NEWS_MCP_TOKEN, 'content-type': 'application/json' } }), currentEnv, deps);
          nestedResults.push(JSON.parse((await nested.json()).result.content[0].text));
        };
        // NEWS_DB as the writer sees it: right after the writer reads the item it
        // will update, an armed hook runs another call to completion.
        const hooked = (db) => {
          const sqlOf = new WeakMap();
          return {
            prepare(sql) {
              const statement = db.prepare(sql);
              return { bind(...values) { const bound = statement.bind(...values); sqlOf.set(bound, sql); return bound; } };
            },
            async batch(statements) {
              const sql = sqlOf.get(statements[0]) ?? '';
              let receipts;
              try {
                receipts = await db.batch(statements);
              } finally {
                // The clock moves on while this statement runs (it may fail, as a refused charge does).
                if (sqlTick && sql.trimStart().startsWith(sqlTick.startsWith)) { clock = Date.parse(sqlTick.to); sqlTick = null; }
              }
              const itemRead = hook?.when === 'item-read' && sql.trimStart().startsWith('SELECT id, kind') && sql.includes('FROM news_item WHERE id = ?1');
              const statusRead = hook?.when === 'status-read' && sql.trimStart().startsWith('SELECT status FROM news_item WHERE id = ?1');
              // Right after a publish read the store page's last read, before it claims a new one.
              const linkRead = hook?.when === 'link-read' && sql.trimStart().startsWith('SELECT read_id');
              if (itemRead || statusRead || linkRead) {
                const { name = 'news_publish', args, sql: write, params = [] } = hook;
                hook = null;
                if (write) await db.prepare(write).bind(...params).run();
                else await runNested(name, args);
              }
              return receipts;
            },
          };
        };
        let reviews = 0;
        let linkReads = 0;
        let tick = null;
        let sqlTick = null;
        let storeChargedAtLookup = [];
        const fill = (text) => ({ ja: text.ja ?? text.en, en: text.en ?? text.ja, 'zh-Hant': text['zh-Hant'] ?? text.en ?? text.ja, 'zh-Hans': text['zh-Hans'] ?? text.en ?? text.ja });
        const deps = {
          now: () => new Date(clock),
          bodyDeadlineMs: 200,
          async reviewWording(env, draft) { reviews++; return { title: fill(draft.title), summary: fill(draft.summary) }; },
          async linkImage(url) {
            linkReads++;
            // What the ledger already holds when the store is asked: the lookup must be charged first.
            const day = new Date(clock + 9 * 3600000).toISOString().slice(0, 10);
            const row = await currentEnv.NEWS_DB.prepare("SELECT coalesce(sum(used), 0) AS n FROM news_call_budget WHERE kind = 'store' AND day = ?1").bind(day).first();
            storeChargedAtLookup.push(row.n);
            const answer = storeQueue.length ? storeQueue.shift() : storeMode;
            if (duringLookup) {
              const { name = 'news_publish', args, sql: write, params = [] } = duringLookup;
              duringLookup = null;
              if (write) await currentEnv.NEWS_DB.prepare(write).bind(...params).run();
              else await runNested(name, args);
            }
            if (typeof answer === 'number') throw new LinkStatusError(answer);
            if (answer === 'none' || url.includes('no-preview')) return null;
            // An image the column refuses, as if the parser had let it through.
            if (url.includes('bad-image')) return 'https://store.vspo.jp/cdn/shop/files/a/../b.png?width=960';
            return 'https://store.vspo.jp/cdn/shop/files/x.png?width=960';
          },
          async postAuthor(handle, id) {
            oembedCalls.push(id);
            // X answers late: the clock moves on while this post is verified.
            if (tick && tick.statusId === id) { clock = Date.parse(tick.to); tick = null; }
            if (hook && hook.statusId === id) {
              // Interleave another call exactly while this one verifies its sources.
              const { name = 'news_publish', args } = hook;
              hook = null;
              await runNested(name, args);
            }
            return authors[id] ?? null;
          },
          async roster() {
            if (rosterMode === 'fail') throw new Error('APP_DB unavailable');
            return [{ slug: 'yakumo-beni', names: ['八雲べに', 'Yakumo Beni'], xHandles: ['beni_yakumo'] }];
          },
        };
        export default { async fetch(request, env) {
          currentEnv = env;
          const u = new URL(request.url);
          const input = request.method === 'POST' && u.pathname.startsWith('/fixture/') && u.pathname !== '/fixture/feed-db-mcp' ? await request.json() : null;
          switch (u.pathname) {
            case '/fixture/clock': clock = Date.parse(input); return Response.json(true);
            case '/fixture/authors': Object.assign(authors, input); return Response.json(true);
            case '/fixture/roster': rosterMode = input; return Response.json(true);
            case '/fixture/store': storeMode = input; return Response.json(true);
            case '/fixture/store-queue': storeQueue = input; return Response.json(true);
            case '/fixture/during-lookup': duringLookup = input; return Response.json(true);
            case '/fixture/interleave': hook = input; return Response.json(true);
            case '/fixture/streamed-body': {
              let pulled = 0;
              const chunk = new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"ping","pad":"' + 'x'.repeat(8000));
              const body = new ReadableStream({ pull(controller) {
                if (pulled >= input.bytes) return controller.close();
                pulled += chunk.byteLength;
                controller.enqueue(chunk);
              } });
              const response = await handleNewsMcp(new Request('${ORIGIN}/api/news/mcp', { method: 'POST', body,
                headers: { authorization: 'Bearer ' + env.NEWS_MCP_TOKEN, 'content-type': 'application/json' } }), env, deps);
              return Response.json({ status: response.status, pulled });
            }
            case '/fixture/nested': { const out = nestedResults; nestedResults = []; return Response.json(out); }
            case '/fixture/hanging-body': {
              // A complete, valid publish followed by a body that never ends.
              const prefix = new TextEncoder().encode(JSON.stringify(input.message));
              let sent = false;
              const body = new ReadableStream({ pull(controller) {
                if (sent) return new Promise(() => {});
                sent = true;
                controller.enqueue(prefix);
              } });
              const response = await handleNewsMcp(new Request('${ORIGIN}/api/news/mcp', { method: 'POST', body,
                headers: { authorization: 'Bearer ' + env.NEWS_MCP_TOKEN, 'content-type': 'application/json' } }), env, deps);
              return Response.json({ status: response.status });
            }
            case '/fixture/first': return Response.json(await env.NEWS_DB.prepare(input.sql).bind(...(input.params ?? [])).first());
            case '/fixture/count': {
              const row = await env.NEWS_DB.prepare('SELECT count(*) AS n, sum(status_id = ?2) AS p FROM news_source WHERE item_id = ?1')
                .bind(input.item, input.post ?? '').first();
              return Response.json({ sources: row.n, hasP: row.p === 1 });
            }
            case '/fixture/oembed-calls': { const calls = oembedCalls; oembedCalls = []; return Response.json(calls); }
            case '/fixture/reviews': { const n = reviews; reviews = 0; return Response.json(n); }
            case '/fixture/link-reads': { const n = linkReads; linkReads = 0; return Response.json(n); }
            case '/fixture/tick-on-verify': tick = input; return Response.json(true);
            case '/fixture/tick-on-sql': sqlTick = input; return Response.json(true);
            case '/fixture/store-charged-at-lookup': { const v = storeChargedAtLookup; storeChargedAtLookup = []; return Response.json(v); }
            case '/fixture/sql':
              try { await env[input.db].prepare(input.sql).bind(...input.params).run(); return Response.json({ ok: true }); }
              catch (error) { return Response.json({ ok: false, error: String(error?.message ?? error) }); }
            case '/fixture/feed': {
              const counter = { rows: 0 };
              const items = await readNewsFeed(metered(env[u.searchParams.get('db')], counter), new Date(clock));
              return Response.json({ items, rowsRead: counter.rows });
            }
            case '/fixture/feed-db-mcp': {
              const counter = { rows: 0 };
              const response = await handleNewsMcp(request, { ...env, NEWS_DB: metered(env.FEED_DB, counter) }, deps);
              const out = new Response(response.body, response);
              out.headers.set('x-rows-read', String(counter.rows));
              return out;
            }
            default: return handleNewsMcp(request, { ...env, NEWS_DB: hooked(env.NEWS_DB) }, deps);
          }
        }};`,
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
  });
  mf = new Miniflare({ ...convertV4MiniflareOptions({
    cf: false,
    workers: [{ name: 'news-integrity-test', modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-09-01',
      d1Databases: { NEWS_DB: 'news-integrity-test', FEED_DB: 'news-feed-bounds-test' }, bindings: { NEWS_MCP_TOKEN: TOKEN } }],
  }), telemetry: { enabled: false } });
  for (const name of ['NEWS_DB', 'FEED_DB']) {
    const db = await mf.getD1Database(name);
    for (const statement of newsMigrations()) await db.exec(statement);
  }
  await fixture('authors', Object.fromEntries([A, B, C, D, E, F, G, H].map((id) => [id, 'Vspo77'])));
}, 60_000);
afterAll(async () => { await mf?.dispose(); });

describe('transport', () => {
  it('stops reading an oversized body that has no Content-Length', async () => {
    // Streamed inside the runtime (no Content-Length), so the count is exact and no socket races the reply.
    const { status, pulled } = await fixture('streamed-body', { bytes: 1_048_576 });
    expect(status).toBe(413);
    expect(pulled).toBeLessThan(64 * 1024);
  });
});

describe('body deadline', () => {
  it('refuses a body that never ends, without executing the complete JSON already read', async () => {
    await fixture('oembed-calls');
    const before = (await feed()).items.length;
    const message = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'news_publish', arguments: { ...base, sources: [url(H)] } } };
    expect(await fixture('hanging-body', { message })).toEqual({ status: 408 });
    expect(await fixture('oembed-calls')).toEqual([]);
    expect((await feed()).items).toHaveLength(before);
  });
});

describe('source ownership', () => {
  it('rolls back a write whose source a concurrent publish claimed, then merges into the owner on retry', async () => {
    await fixture('interleave', { statusId: B, args: { ...base, summary: { en: 'first' }, sources: [url(A), url(B)] } });
    const loser = await tool('news_publish', { ...base, summary: { en: 'second' }, sources: [url(B)] });
    expect(loser).toMatchObject({ isError: false, value: { action: 'updated', id: `x-${A}` } });
    const { items } = await feed();
    expect(items.map((i) => i.id)).toEqual([`x-${A}`]);
    expect(items[0].sources.map((s) => s.statusId)).toEqual([A, B]);
    expect(items[0].summary).toMatchObject({ en: 'second' });
  });

  it('refuses sources that already belong to two different items, writing nothing', async () => {
    expect((await tool('news_publish', { ...base, sources: [url(C)] })).value.action).toBe('created');
    const both = await tool('news_publish', { ...base, summary: { en: 'joined' }, sources: [url(A), url(C)] });
    expect(both.isError).toBe(true);
    expect(both.value.errors).toEqual([`sources: these posts belong to different items (x-${A}, x-${C}); publish them separately`]);
  });
});

describe('merged updates', () => {
  const event = { ...base, kind: 'event', starts_at: '2026-10-20T10:00:00+09:00', ends_at: '2026-10-21T22:00:00+09:00', stream_url: 'https://youtu.be/qmNvXrykAJs', sources: [url(G)] };

  it('validates the merged dates, not only the incoming ones', async () => {
    expect((await tool('news_publish', event)).value.action).toBe('created');
    const inverted = await tool('news_publish', { ...base, kind: 'event', starts_at: '2026-10-25T10:00:00+09:00', sources: [url(G)] });
    expect(inverted).toMatchObject({ isError: true, value: { errors: ['ends_at: the updated item would end before it starts; send both dates or clear ends_at'] } });
  });

  it('removes a field only on an explicit clear', async () => {
    const cleared = await tool('news_publish', { ...base, kind: 'event', starts_at: '2026-10-25T10:00:00+09:00', clear: ['ends_at', 'stream_url'], sources: [url(G)] });
    expect(cleared.value.action).toBe('updated');
    const item = (await feed()).items.find((i) => i.id === `x-${G}`);
    expect(item).toMatchObject({ startsAt: '2026-10-25T01:00:00Z', endsAt: null, streamRef: null });
  });

  it('keeps the database consistent even if the writer were bypassed', async () => {
    const row = (startsAt, endsAt) => sql('NEWS_DB',
      `INSERT INTO news_item (id, kind, importance, title, summary, members, starts_at, ends_at, status, last_posted_at, created_at, updated_at)
       VALUES ('x-1000000000000000001', 'event', 1, '{"en":"t"}', '{"en":"s"}', '[]', ?1, ?2, 'published', '2026-10-08T00:00:00Z', '2026-10-08T00:00:00Z', '2026-10-08T00:00:00Z')`,
      [startsAt, endsAt]);
    expect(await row('2026-10-25T01:00:00Z', '2026-10-21T13:00:00Z')).toMatchObject({ ok: false, error: expect.stringMatching(/CHECK constraint/) });
    expect(await row('not-a-date', null)).toMatchObject({ ok: false, error: expect.stringMatching(/CHECK constraint/) });
    expect(await row(null, 'not-a-date')).toMatchObject({ ok: false, error: expect.stringMatching(/CHECK constraint/) });
    // Linked-page images: store.vspo.jp's image CDN only, the one host the page's CSP admits.
    const linked = (link, image) => sql('NEWS_DB',
      `INSERT INTO news_item (id, kind, importance, title, summary, members, link_url, link_image_url, status, last_posted_at, created_at, updated_at)
       VALUES ('x-1000000000000000002', 'merch', 1, '{"en":"t"}', '{"en":"s"}', '[]', ?1, ?2, 'published', '2026-10-08T00:00:00Z', '2026-10-08T00:00:00Z', '2026-10-08T00:00:00Z')`,
      [link, image]);
    expect(await linked('https://example.com/p', null)).toMatchObject({ ok: false, error: expect.stringMatching(/CHECK constraint/) });
    expect(await linked('https://store.vspo.jp/p', 'https://example.com/x.png')).toMatchObject({ ok: false, error: expect.stringMatching(/CHECK constraint/) });
    // Dot segments, literal or encoded, would normalize outside the CDN path.
    for (const image of [
      'https://store.vspo.jp/cdn/shop/../../account', 'https://store.vspo.jp/cdn/shop/%2e%2e/%2E%2e/account',
      'https://store.vspo.jp/cdn/shop/files/..?width=960', 'https://store.vspo.jp/cdn/shop/./files/x.png', 'https://store.vspo.jp/cdn/shop/files/.?width=960',
    ]) {
      expect(await linked('https://store.vspo.jp/p', image), image).toMatchObject({ ok: false, error: expect.stringMatching(/CHECK constraint/) });
    }
    // Dots inside a file name are not a segment: what the parser accepts, the column accepts.
    for (const image of ['https://store.vspo.jp/cdn/shop/files/product..png?width=960', 'https://store.vspo.jp/cdn/shop/files/..png?width=960']) {
      expect(await linked('https://store.vspo.jp/p', image), image).toEqual({ ok: true });
      expect(await sql('NEWS_DB', "DELETE FROM news_item WHERE id = 'x-1000000000000000002'")).toEqual({ ok: true });
    }
    expect(await linked('https://store.vspo.jp/p', 'https://store.vspo.jp/cdn/shop/files/x.png?width=960')).toEqual({ ok: true });
    expect(await sql('NEWS_DB', "DELETE FROM news_item WHERE id = 'x-1000000000000000002'")).toEqual({ ok: true });
  });
});

describe('budget and source age', () => {
  it('has no daily write cap: a write past the old 24 a day is published (owner, launch 2026-10-09)', async () => {
    expect((await tool('news_publish', { ...base, sources: [url(D)] })).value.action).toBe('created');
    // A legacy day counter at the old cap changes nothing: writes are no longer counted.
    expect(await sql('NEWS_DB', "INSERT INTO news_budget (period, used) VALUES ('d:2026-10-08', 24) ON CONFLICT (period) DO UPDATE SET used = 24")).toEqual({ ok: true });
    expect((await tool('news_publish', { ...base, summary: { en: 'past the old cap' }, sources: [url(H)] })).value.action).toBe('created');
    expect((await tool('news_context', {})).value.budget).not.toHaveProperty('day');
  });

  it('does not call Gemini once the day\'s reviews are used, and a re-publish that changes nothing needs none', async () => {
    expect(await sql('NEWS_DB', "INSERT INTO news_call_budget (kind, day, used) VALUES ('review', '2026-10-08', 60) ON CONFLICT (kind, day) DO UPDATE SET used = 60")).toEqual({ ok: true });
    await fixture('reviews');
    const unreviewed = await tool('news_publish', { ...base, summary: { en: 'new wording' }, sources: [url(D)] });
    expect(unreviewed.value.errors).toEqual(['wording review: 60 reviews per day used; retry after 2026-10-08T15:00:00Z']);
    expect(await fixture('reviews')).toBe(0);
    expect((await tool('news_publish', { ...base, sources: [url(D)] })).value.action).toBe('unchanged');
  });

  it("lets a follow-up after 30 days cite the item's first post, and refuses a new post that old", async () => {
    await fixture('clock', '2026-11-08T12:00:00Z');
    const followUp = await tool('news_publish', { ...base, summary: { en: 'a month later' }, sources: [url(D), url(E)] });
    expect(followUp.value).toMatchObject({ action: 'updated', id: `x-${D}` });
    await fixture('oembed-calls');
    const stale = await tool('news_publish', { ...base, sources: [url(F)] });
    expect(stale.value.errors).toEqual([`sources: post ${F} is older than 30 days; only an item that already cites it may`]);
    expect(await fixture('oembed-calls')).toEqual([]);
  });
});

describe('roster outage', () => {
  it('fails publish retriably but still serves context and withdraw', async () => {
    await fixture('roster', 'fail');
    try {
      const publish = await tool('news_publish', { ...base, summary: { en: 'during outage' }, sources: [url(D)] });
      expect(publish.value.errors).toEqual(['roster: unavailable; retry next run']);
      const context = await tool('news_context', {});
      expect(context.isError).toBe(false);
      expect(context.value).toMatchObject({ roster: [], warnings: ['roster unavailable; member names are not listed'] });
      expect((await tool('news_withdraw', { id: `x-${C}`, reason: 'outage test' })).value.action).toBe('withdrawn');
    } finally {
      await fixture('roster', 'ok');
    }
  });
});

describe('concurrent updates to one item', () => {
  const cols = 'id, kind, importance, title, summary, members, starts_at, ends_at, status, last_posted_at, created_at, updated_at';
  const seed = async (first, count, endsAt) => {
    const ids = Array.from({ length: count }, (_, i) => snow(`2026-10-09T${String(i).padStart(2, '0')}:00:00Z`, first + i));
    const last = `2026-10-09T${String(count - 1).padStart(2, '0')}:00:00Z`;
    expect(await sql('NEWS_DB', `INSERT INTO news_item (${cols}) VALUES (?1, 'event', 2, '{"en":"seeded"}', '{"en":"seeded"}', '[]', NULL, ?2, 'published', ?3, ?3, ?3)`,
      [`x-${ids[0]}`, endsAt, last])).toEqual({ ok: true });
    for (const [i, id] of ids.entries()) {
      expect(await sql('NEWS_DB', 'INSERT INTO news_source (status_id, item_id, handle, posted_at, official) VALUES (?1, ?2, ?3, ?4, 1)',
        [id, `x-${ids[0]}`, 'Vspo77', `2026-10-09T${String(i).padStart(2, '0')}:00:00Z`])).toEqual({ ok: true });
    }
    await fixture('authors', Object.fromEntries(ids.map((id) => [id, 'Vspo77'])));
    return ids;
  };
  const newPost = async (iso, seq) => {
    const id = snow(iso, seq);
    await fixture('authors', { [id]: 'Vspo77' });
    return id;
  };

  beforeAll(async () => { await fixture('clock', '2026-10-10T01:00:00Z'); });
  beforeEach(async () => { await fixture('nested'); });

  it('refuses the loser at the source cap instead of committing a 17th post', async () => {
    const ids = await seed(200, 15, '2026-10-20T14:59:00Z');
    const P = await newPost('2026-10-09T20:00:00Z', 300);
    const Q = await newPost('2026-10-09T21:00:00Z', 301);
    await fixture('interleave', { when: 'item-read', args: { ...base, kind: 'event', summary: { en: 'B' }, sources: [url(ids[0]), url(Q)] } });
    const a = await tool('news_publish', { ...base, kind: 'event', summary: { en: 'A' }, sources: [url(ids[0]), url(P)] });
    expect(await fixture('nested')).toEqual([{ action: 'updated', id: `x-${ids[0]}`, warnings: [] }]);
    expect(a.value.errors).toEqual([`sources: x-${ids[0]} already cites 16 posts (at most 16); publish newer news as a new item`]);
    const count = await fixture('count', { item: `x-${ids[0]}` });
    expect(count).toEqual({ sources: 16, hasP: false });
  });

  it("re-merges the loser against the winner's write: a clear survives and activity time never goes back", async () => {
    const ids = await seed(400, 2, '2026-10-20T14:59:00Z');
    const P = await newPost('2026-10-09T05:00:00Z', 500);
    const Q = await newPost('2026-10-09T06:00:00Z', 501);
    await fixture('interleave', { when: 'item-read', args: { ...base, kind: 'event', summary: { en: 'B' }, clear: ['ends_at'], sources: [url(ids[0]), url(Q)] } });
    const a = await tool('news_publish', { ...base, kind: 'event', summary: { en: 'A' }, sources: [url(ids[0]), url(P)] });
    expect(a.value).toMatchObject({ action: 'updated', id: `x-${ids[0]}` });
    const item = (await feed()).items.find((i) => i.id === `x-${ids[0]}`);
    expect(item).toMatchObject({ endsAt: null, lastPostedAt: '2026-10-09T06:00:00Z', summary: { en: 'A' } });
    expect(item.sources.map((s) => s.statusId).sort()).toEqual([ids[0], ids[1], P, Q].sort());
  });

  it("reviews the loser's wording again against the winner's write instead of reusing a stale review", async () => {
    const ids = await seed(900, 1, null);
    const P = await newPost('2026-10-09T09:00:00Z', 950);
    await fixture('interleave', { when: 'item-read', args: { ...base, summary: { ja: '勝者の要約' }, sources: [url(ids[0])] } });
    await fixture('reviews');
    const a = await tool('news_publish', { ...base, summary: { en: 'loser' }, sources: [url(ids[0]), url(P)] });
    expect(await fixture('nested')).toEqual([{ action: 'updated', id: `x-${ids[0]}`, warnings: [] }]);
    expect(a.value).toMatchObject({ action: 'updated', id: `x-${ids[0]}` });
    const item = (await feed()).items.find((i) => i.id === `x-${ids[0]}`);
    // The winner's Japanese survives and the loser's English lands on top of it.
    expect(item.summary).toMatchObject({ ja: '勝者の要約', en: 'loser' });
    // The winner, the loser's first attempt, and its retry against the new draft.
    expect(await fixture('reviews')).toBe(3);
  });

  it('reads a new store link once, even when the write is retried', async () => {
    const ids = await seed(960, 1, null);
    const P = await newPost('2026-10-09T10:00:00Z', 970);
    await fixture('interleave', { when: 'item-read', args: { ...base, summary: { en: 'winner' }, sources: [url(ids[0])] } });
    await fixture('link-reads');
    const a = await tool('news_publish', { ...base, summary: { en: 'loser' }, link_url: 'https://store.vspo.jp/products/x', sources: [url(ids[0]), url(P)] });
    expect(a.value).toMatchObject({ action: 'updated', id: `x-${ids[0]}` });
    expect(await fixture('link-reads')).toBe(1);
  });

  it('refuses an update to an item withdrawn after it was read, charging nothing and attaching nothing', async () => {
    const ids = await seed(600, 1, null);
    const P = await newPost('2026-10-09T07:00:00Z', 700);
    await fixture('interleave', { when: 'item-read', name: 'news_withdraw', args: { id: `x-${ids[0]}`, reason: 'withdrawn mid-publish' } });
    const a = await tool('news_publish', { ...base, summary: { en: 'late' }, sources: [url(ids[0]), url(P)] });
    expect(await fixture('nested')).toEqual([{ action: 'withdrawn', id: `x-${ids[0]}` }]);
    expect(a.value.errors).toEqual([`id: x-${ids[0]} was withdrawn; it is not republished`]);
    expect(await fixture('count', { item: `x-${ids[0]}`, post: P })).toEqual({ sources: 1, hasP: false });
  });
});

describe('concurrent withdrawals', () => {
  it('changes the item and charges the withdrawal budget once', async () => {
    const id = snow('2026-10-09T08:00:00Z', 800);
    await fixture('authors', { [id]: 'Vspo77' });
    expect((await tool('news_publish', { ...base, sources: [url(id)] })).value.action).toBe('created');
    const used = async () => (await fixture('first', { sql: "SELECT used FROM news_budget WHERE period = 'w:2026-10-10'" }))?.used ?? 0;
    const before = await used();
    await fixture('nested');
    await fixture('interleave', { when: 'status-read', name: 'news_withdraw', args: { id: `x-${id}`, reason: 'first' } });
    const outer = await tool('news_withdraw', { id: `x-${id}`, reason: 'second' });
    expect(await fixture('nested')).toEqual([{ action: 'withdrawn', id: `x-${id}` }]);
    expect(outer.value.errors).toEqual([`id: no published item x-${id}`]);
    expect(await used()).toBe(before + 1);
    expect(await fixture('first', { sql: 'SELECT status, revision, withdraw_reason AS reason FROM news_item WHERE id = ?1', params: [`x-${id}`] }))
      .toEqual({ status: 'withdrawn', revision: 1, reason: 'first' });
  });
});

describe('feed bounds', () => {
  beforeAll(async () => {
    const at = '2026-10-08T00:00:00Z';
    const cols = 'id, kind, importance, title, summary, members, starts_at, ends_at, status, last_posted_at, created_at, updated_at';
    // 2,000 long-expired items, 70 recent undated posts, one older post with a deadline tomorrow.
    expect(await sql('FEED_DB', `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
      INSERT INTO news_item (${cols}) SELECT 'x-' || (1000000000000000000 + i), 'event', 1, '{"en":"old"}', '{"en":"old"}', '[]',
        '2026-02-25T00:00:00Z', '2026-03-01T00:00:00Z', 'published', '2026-02-20T00:00:00Z', '${at}', '${at}' FROM n`)).toEqual({ ok: true });
    expect(await sql('FEED_DB', `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 70)
      INSERT INTO news_item (${cols}) SELECT 'x-' || (3000000000000000000 + i), 'announcement', 1, '{"en":"recent"}', '{"en":"recent"}', '[]',
        NULL, NULL, 'published', strftime('%Y-%m-%dT%H:%M:%SZ', '2026-10-08T12:00:00Z', '-' || i || ' hours'), '${at}', '${at}' FROM n`)).toEqual({ ok: true });
    expect(await sql('FEED_DB', `INSERT INTO news_item (${cols}) VALUES ('x-2000000000000000001', 'merch', 2, '{"en":"deadline"}', '{"en":"closes tomorrow"}', '[]',
      NULL, '2026-10-09T14:59:00Z', 'published', '2026-09-18T00:00:00Z', '${at}', '${at}')`)).toEqual({ ok: true });
    // One recent item cited by ten posts over the month: the first names the item.
    for (let i = 0; i < 10; i++) {
      const id = snow(`2026-09-${String(10 + i * 2).padStart(2, '0')}T00:00:00Z`, 100 + i);
      expect(await sql('FEED_DB', 'INSERT INTO news_source (status_id, item_id, handle, posted_at, official) VALUES (?1, ?2, ?3, ?4, 1)',
        [id, 'x-3000000000000000001', 'Vspo77', `2026-09-${String(10 + i * 2).padStart(2, '0')}T00:00:00Z`])).toEqual({ ok: true });
    }
    await fixture('clock', '2026-10-08T13:00:00Z');
  });

  it('keeps an imminent deadline behind sixty newer posts', async () => {
    const { items } = await feed('FEED_DB');
    expect(items.some((i) => i.id === 'x-2000000000000000001')).toBe(true);
    expect(items.filter((i) => i.title.en === 'recent')).toHaveLength(60);
  });

  it("marks an item official from all of its posts, not only the ones the page shows", async () => {
    const at = '2026-10-08T00:00:00Z';
    const cols = 'id, kind, importance, title, summary, members, starts_at, ends_at, status, last_posted_at, created_at, updated_at';
    for (const [item, officials] of [['x-4000000000000000001', [0, 1, 0, 0, 0]], ['x-4000000000000000002', [0, 0]]]) {
      expect(await sql('FEED_DB', `INSERT INTO news_item (${cols}) VALUES (?1, 'collab', 2, '{"en":"partner"}', '{"en":"s"}', '[]', NULL, NULL, 'published', '2026-10-08T12:30:00Z', '${at}', '${at}')`, [item])).toEqual({ ok: true });
      for (const [i, official] of officials.entries()) {
        const posted = `2026-10-0${i + 1}T00:00:00Z`;
        expect(await sql('FEED_DB', 'INSERT INTO news_source (status_id, item_id, handle, posted_at, official) VALUES (?1, ?2, ?3, ?4, ?5)',
          [snow(posted, Number(item.slice(-1)) * 10 + i), item, official ? 'Vspo77' : 'partner_brand', posted, official])).toEqual({ ok: true });
      }
    }
    const { items } = await feed('FEED_DB');
    const middle = items.find((i) => i.id === 'x-4000000000000000001');
    expect(middle.sources.some((s) => s.official)).toBe(false);
    expect(middle.official).toBe(true);
    expect(items.find((i) => i.id === 'x-4000000000000000002').official).toBe(false);
  });

  it("returns each item's first post and newest ones, never dropping an item's sources", async () => {
    const { items } = await feed('FEED_DB');
    const cited = items.find((i) => i.id === 'x-3000000000000000001');
    expect(cited.sources.map((s) => s.postedAt)).toEqual(['2026-09-10T00:00:00Z', '2026-09-24T00:00:00Z', '2026-09-26T00:00:00Z', '2026-09-28T00:00:00Z']);
  });

  it('reads a bounded number of rows however long the expired history is', async () => {
    const { items, rowsRead } = await feed('FEED_DB');
    expect(items.length).toBeLessThanOrEqual(140);
    expect(rowsRead).toBeLessThan(600);
    const context = await tool('news_context', { limit: 25 }, '/fixture/feed-db-mcp');
    expect(context.value.items).toHaveLength(25);
    expect(context.rowsRead).toBeLessThan(200);
  });
});

describe('JST day boundary', () => {
  it('charges a Gemini review and its write to the day they happen, not the day the request arrived', async () => {
    const id = snow('2026-10-11T14:00:00Z', 990);
    await fixture('authors', { [id]: 'Vspo77' });
    await fixture('clock', '2026-10-11T14:59:59Z'); // 23:59:59 JST, Oct 11
    expect(await sql('NEWS_DB', "INSERT INTO news_call_budget (kind, day, used) VALUES ('review', '2026-10-11', 60) ON CONFLICT (kind, day) DO UPDATE SET used = 60")).toEqual({ ok: true });
    await fixture('tick-on-verify', { statusId: id, to: '2026-10-11T15:00:01Z' }); // X answers after midnight
    await fixture('reviews');
    const published = await tool('news_publish', { ...base, summary: { en: 'after midnight' }, sources: [url(id)] });
    expect(published.value).toMatchObject({ action: 'created' });
    expect(await fixture('reviews')).toBe(1);
    expect(await fixture('first', { sql: "SELECT used FROM news_call_budget WHERE kind = 'review' AND day = '2026-10-12'" })).toEqual({ used: 1 });
    expect(await fixture('first', { sql: "SELECT used FROM news_call_budget WHERE kind = 'review' AND day = '2026-10-11'" })).toEqual({ used: 60 });
  });
});

describe('store lookups', () => {
  const link = (n) => `https://store.vspo.jp/products/lookup-${n}`;
  const used = async () => (await fixture('first', { sql: "SELECT used FROM news_call_budget WHERE kind = 'store' AND day = '2026-10-12'" }))?.used ?? 0;

  it('charges every store lookup before it is sent', async () => {
    await fixture('clock', '2026-10-12T03:00:00Z');
    const id = snow('2026-10-12T01:00:00Z', 1001);
    await fixture('authors', { [id]: 'Vspo77' });
    await fixture('link-reads');
    await fixture('store-charged-at-lookup');
    expect((await tool('news_publish', { ...base, link_url: link(1), sources: [url(id)] })).value.action).toBe('created');
    expect(await fixture('link-reads')).toBe(1);
    // The ledger already held this lookup when the store was asked.
    expect(await fixture('store-charged-at-lookup')).toEqual([1]);
    expect(await used()).toBe(1);
  });

  it('publishes without the image once the day\'s store lookups are used, without asking the store', async () => {
    const id = snow('2026-10-12T01:30:00Z', 1002);
    await fixture('authors', { [id]: 'Vspo77' });
    expect(await sql('NEWS_DB', "UPDATE news_call_budget SET used = 30 WHERE kind = 'store' AND day = '2026-10-12'")).toEqual({ ok: true });
    await fixture('link-reads');
    const published = await tool('news_publish', { ...base, link_url: link(2), sources: [url(id)] });
    expect(published.value).toMatchObject({ action: 'created', warnings: ['link_url: 30 store lookups per day used; the image can be read again after 2026-10-12T15:00:00Z'] });
    expect(await fixture('link-reads')).toBe(0);
    expect((await feed()).items.find((i) => i.id === `x-${id}`)?.imageUrl).toBeNull();
    expect(await used()).toBe(30);
  });
});

describe('JST day boundary inside a database call', () => {
  it('admits a review on the new day when the old day refused it as midnight passed', async () => {
    const id = snow('2026-10-14T14:00:00Z', 1100);
    await fixture('authors', { [id]: 'Vspo77' });
    await fixture('clock', '2026-10-14T14:59:59Z'); // 23:59:59 JST, Oct 14
    expect(await sql('NEWS_DB', "INSERT INTO news_call_budget (kind, day, used) VALUES ('review', '2026-10-14', 60)")).toEqual({ ok: true });
    // The refused charge returns after midnight.
    await fixture('tick-on-sql', { startsWith: 'INSERT INTO news_call_budget', to: '2026-10-14T15:00:01Z' });
    await fixture('reviews');
    const published = await tool('news_publish', { ...base, summary: { en: 'refused, then a new day' }, sources: [url(id)] });
    expect(published.value).toMatchObject({ action: 'created' });
    expect(await fixture('reviews')).toBe(1);
    expect(await fixture('first', { sql: "SELECT used FROM news_call_budget WHERE kind = 'review' AND day = '2026-10-15'" })).toEqual({ used: 1 });
  });

  it('stamps the image fallback write at the time it is written', async () => {
    const id = snow('2026-10-16T14:00:00Z', 1200);
    await fixture('authors', { [id]: 'Vspo77' });
    await fixture('clock', '2026-10-16T14:59:59Z'); // 23:59:59 JST, Oct 16
    // The first write (with the refused image) returns after midnight.
    await fixture('tick-on-sql', { startsWith: 'INSERT INTO news_item', to: '2026-10-16T15:00:01Z' });
    const published = await tool('news_publish', { ...base, summary: { en: 'fallback after midnight' }, link_url: 'https://store.vspo.jp/products/bad-image', sources: [url(id)] });
    expect(published.value).toMatchObject({ action: 'created', warnings: ["link_url: the page's image could not be stored; the post's own media is shown"] });
    expect(await fixture('first', { sql: 'SELECT updated_at AS at, link_image_url AS image FROM news_item WHERE id = ?1', params: [`x-${id}`] }))
      .toEqual({ at: '2026-10-16T15:00:01Z', image: null });
    expect(await fixture('count', { item: `x-${id}`, post: id })).toEqual({ sources: 1, hasP: true });
  });
});

describe('store lookup retries', () => {
  const IMAGE = 'https://store.vspo.jp/cdn/shop/files/x.png?width=960';
  const at = (iso) => fixture('clock', iso);
  const storeUsed = async (day) => (await fixture('first', { sql: "SELECT used FROM news_call_budget WHERE kind = 'store' AND day = ?1", params: [day] }))?.used ?? 0;
  const imageOf = async (id) => (await fixture('first', { sql: 'SELECT link_image_url AS image FROM news_item WHERE id = ?1', params: [`x-${id}`] }))?.image ?? null;
  // Reads are tracked per store page, whatever item links it.
  const check = (link) => fixture('first', { sql: 'SELECT checked_at AS at, failures FROM news_link_check WHERE link_url = ?1', params: [link] });
  const candidate = async (link) => (await fixture('first', { sql: 'SELECT image FROM news_link_check WHERE link_url = ?1', params: [link] }))?.image ?? null;
  const item = async (iso, seq, link) => {
    const id = snow(iso, seq);
    await fixture('authors', { [id]: 'Vspo77' });
    return { id, args: { ...base, kind: 'merch', summary: { en: `store ${seq}` }, link_url: link, sources: [url(id)] } };
  };
  const failed = (reason, after) => `link_url: the page could not be read now (${reason}); ${after ? `it can be read again after ${after}` : 'only an update reads it again'}`;
  const cooling = (last, after) => `link_url: the page could not be read at ${last}; it can be read again after ${after}`;
  const spent = (after) => `link_url: 30 store lookups per day used; the image can be read again after ${after}`;

  beforeEach(async () => {
    await fixture('store', 'ok');
    await fixture('store-queue', []);
    await fixture('link-reads');
    await fixture('store-charged-at-lookup');
    await fixture('nested');
  });
  afterAll(async () => { await fixture('store', 'ok'); await fixture('store-queue', []); });

  let first;
  it('names the status the store refused with, and an identical re-send inside the cooldown asks nothing', async () => {
    await at('2026-10-20T01:00:00Z'); // 10:00 JST
    first = await item('2026-10-20T00:00:00Z', 2001, 'https://store.vspo.jp/products/retry-1');
    await fixture('store', 403);
    const created = await tool('news_publish', first.args);
    expect(created.value).toEqual({ action: 'created', id: `x-${first.id}`, warnings: [failed('store answered 403', '2026-10-20T02:00:00Z')] });
    expect(await fixture('link-reads')).toBe(1);
    expect(await storeUsed('2026-10-20')).toBe(1);
    expect(await check(first.args.link_url)).toEqual({ at: '2026-10-20T01:00:00Z', failures: 1 });

    await at('2026-10-20T01:59:59Z');
    await fixture('store', 'ok');
    const early = await tool('news_publish', first.args);
    expect(early.value).toEqual({ action: 'unchanged', id: `x-${first.id}`, warnings: [cooling('2026-10-20T01:00:00Z', '2026-10-20T02:00:00Z')] });
    expect(await fixture('link-reads')).toBe(0);
    expect(await storeUsed('2026-10-20')).toBe(1);
  });

  it('reads the page again on an identical re-send once the cooldown has passed, charged before it asks, and writes the image', async () => {
    await at('2026-10-20T02:00:00Z');
    const retried = await tool('news_publish', first.args);
    expect(retried.value).toEqual({ action: 'updated', id: `x-${first.id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(1);
    // The ledger already held this second lookup when the store was asked.
    expect(await fixture('store-charged-at-lookup')).toEqual([2]);
    expect(await storeUsed('2026-10-20')).toBe(2);
    expect(await imageOf(first.id)).toBe(IMAGE);
    expect(await check(first.args.link_url)).toEqual({ at: '2026-10-20T02:00:00Z', failures: 0 });
    // Stored now: later re-sends neither read nor write.
    await at('2026-10-20T05:00:00Z');
    expect((await tool('news_publish', first.args)).value).toEqual({ action: 'unchanged', id: `x-${first.id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(0);
  });

  it('waits twice as long after each failure, stops after four, and still reads the page for an update', async () => {
    await at('2026-10-20T06:00:00Z');
    const { id, args } = await item('2026-10-20T05:30:00Z', 2002, 'https://store.vspo.jp/products/retry-2');
    await fixture('store', 403);
    expect((await tool('news_publish', args)).value.warnings).toEqual([failed('store answered 403', '2026-10-20T07:00:00Z')]);
    await at('2026-10-20T07:00:00Z');
    expect((await tool('news_publish', args)).value).toEqual({ action: 'unchanged', id: `x-${id}`, warnings: [failed('store answered 403', '2026-10-20T09:00:00Z')] });
    await at('2026-10-20T08:59:59Z');
    expect((await tool('news_publish', args)).value.warnings).toEqual([cooling('2026-10-20T07:00:00Z', '2026-10-20T09:00:00Z')]);
    await at('2026-10-20T09:00:00Z');
    expect((await tool('news_publish', args)).value.warnings).toEqual([failed('store answered 403', '2026-10-20T13:00:00Z')]);
    await at('2026-10-20T13:00:00Z');
    expect((await tool('news_publish', args)).value.warnings).toEqual([failed('store answered 403', null)]);
    expect(await fixture('link-reads')).toBe(4);
    expect(await check(args.link_url)).toEqual({ at: '2026-10-20T13:00:00Z', failures: 4 });

    await at('2026-10-20T14:30:00Z');
    await fixture('store', 'ok');
    expect((await tool('news_publish', args)).value).toEqual({ action: 'unchanged', id: `x-${id}`, warnings: [
      'link_url: the page could not be read 4 times in a row; only an update reads it again',
    ] });
    expect(await fixture('link-reads')).toBe(0);
    // An update writes anyway, so it reads the page whatever the re-sends' state.
    expect((await tool('news_publish', { ...args, summary: { en: 'store 2002, updated' } })).value).toEqual({ action: 'updated', id: `x-${id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(1);
    expect(await imageOf(id)).toBe(IMAGE);
  });

  it('asks the store nothing on a due re-send once the store budget is spent', async () => {
    await at('2026-10-21T01:00:00Z'); // 10:00 JST, Oct 21
    const { id, args } = await item('2026-10-21T00:30:00Z', 2003, 'https://store.vspo.jp/products/retry-3');
    await fixture('store', 403);
    expect((await tool('news_publish', args)).value.action).toBe('created');
    await at('2026-10-21T02:00:00Z');
    await fixture('store', 'ok');
    await fixture('link-reads');

    expect(await sql('NEWS_DB', "UPDATE news_call_budget SET used = 30 WHERE kind = 'store' AND day = '2026-10-21'")).toEqual({ ok: true });
    expect((await tool('news_publish', args)).value).toEqual({ action: 'unchanged', id: `x-${id}`, warnings: [spent('2026-10-21T15:00:00Z')] });
    expect(await fixture('link-reads')).toBe(0);
    // The refused admission recorded no read, so the item stays due.
    expect(await check(args.link_url)).toEqual({ at: '2026-10-21T01:00:00Z', failures: 1 });

    expect(await sql('NEWS_DB', "UPDATE news_call_budget SET used = 1 WHERE kind = 'store' AND day = '2026-10-21'")).toEqual({ ok: true });
    expect((await tool('news_publish', args)).value).toEqual({ action: 'updated', id: `x-${id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(1);
    expect(await storeUsed('2026-10-21')).toBe(2);
  });

  it('reads the store once, charged once, for two identical re-sends at the same time', async () => {
    await at('2026-10-21T03:00:00Z');
    const { id, args } = await item('2026-10-21T02:30:00Z', 2004, 'https://store.vspo.jp/products/retry-4');
    await fixture('store', 403);
    expect((await tool('news_publish', args)).value.action).toBe('created');
    await at('2026-10-21T04:00:00Z');
    await fixture('link-reads');
    const before = await storeUsed('2026-10-21');
    // The second re-send runs to completion right after the first read the page's last read.
    await fixture('interleave', { when: 'link-read', args });
    const outer = await tool('news_publish', args);
    expect(await fixture('nested')).toEqual([{ action: 'unchanged', id: `x-${id}`, warnings: [failed('store answered 403', '2026-10-21T06:00:00Z')] }]);
    expect(outer.value).toEqual({ action: 'unchanged', id: `x-${id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(1);
    expect(await storeUsed('2026-10-21')).toBe(before + 1);
    expect(await check(args.link_url)).toEqual({ at: '2026-10-21T04:00:00Z', failures: 2 });
  });

  it('does not ask again once the page answered without an image, and reads a stored link with no recorded read', async () => {
    await at('2026-10-21T05:00:00Z');
    const { id, args } = await item('2026-10-21T04:30:00Z', 2005, 'https://store.vspo.jp/products/no-preview');
    expect((await tool('news_publish', args)).value.warnings).toEqual(['link_url: that page has no preview image']);
    expect(await check(args.link_url)).toEqual({ at: '2026-10-21T05:00:00Z', failures: 0 });
    await at('2026-10-21T09:00:00Z');
    await fixture('link-reads');
    expect((await tool('news_publish', args)).value).toEqual({ action: 'unchanged', id: `x-${id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(0);
    // An item stored before reads were recorded has no row: its next re-send reads the page.
    expect(await sql('NEWS_DB', 'DELETE FROM news_link_check WHERE link_url = ?1', [args.link_url])).toEqual({ ok: true });
    expect((await tool('news_publish', args)).value).toEqual({ action: 'unchanged', id: `x-${id}`, warnings: ['link_url: that page has no preview image'] });
    expect(await fixture('link-reads')).toBe(1);
    expect(await check(args.link_url)).toEqual({ at: '2026-10-21T09:00:00Z', failures: 0 });
  });

  it("admits a re-send's read on the new day when the old day refused it as midnight passed, recording it once", async () => {
    await at('2026-10-22T01:00:00Z');
    const { id, args } = await item('2026-10-22T00:30:00Z', 2006, 'https://store.vspo.jp/products/retry-midnight');
    await fixture('store', 403);
    expect((await tool('news_publish', args)).value.action).toBe('created');
    await at('2026-10-22T14:59:59Z'); // 23:59:59 JST, Oct 22
    await fixture('store', 'ok');
    await fixture('link-reads');
    expect(await sql('NEWS_DB', "UPDATE news_call_budget SET used = 30 WHERE kind = 'store' AND day = '2026-10-22'")).toEqual({ ok: true });
    // The refused charge returns after midnight.
    await fixture('tick-on-sql', { startsWith: 'INSERT INTO news_call_budget', to: '2026-10-22T15:00:01Z' });
    expect((await tool('news_publish', args)).value).toEqual({ action: 'updated', id: `x-${id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(1);
    expect(await storeUsed('2026-10-22')).toBe(30);
    expect(await storeUsed('2026-10-23')).toBe(1);
    expect(await check(args.link_url)).toEqual({ at: '2026-10-22T15:00:01Z', failures: 0 });
  });

  // The hourly routine re-sends nothing already on the page, so it reads images again through these.
  // news_context lists newest first, and an earlier item's follow-up post (Nov 8) heads that list.
  const retryList = async (limit) => (await tool('news_context', { limit })).value.image_retry;
  const retry = (id) => tool('news_retry_image', { id: `x-${id}` });

  it('lists in news_context the items whose store image may be read again, and news_retry_image reads one', async () => {
    await at('2026-10-24T01:00:00Z'); // 10:00 JST, Oct 24
    const failing = await item('2026-10-24T00:10:00Z', 2101, 'https://store.vspo.jp/products/routine-1');
    const shown = await item('2026-10-24T00:20:00Z', 2102, 'https://store.vspo.jp/products/routine-2');
    const plain = await item('2026-10-24T00:30:00Z', 2103, 'https://store.vspo.jp/products/no-preview-routine');
    await fixture('store', 403);
    expect((await tool('news_publish', failing.args)).value.action).toBe('created');
    await fixture('store', 'ok');
    expect((await tool('news_publish', shown.args)).value.warnings).toEqual([]);
    expect((await tool('news_publish', plain.args)).value.warnings).toEqual(['link_url: that page has no preview image']);
    // Inside the wait nothing is listed; after it, only the item whose read failed.
    expect(await retryList(4)).toEqual([]);
    await at('2026-10-24T02:00:00Z');
    expect(await retryList(4)).toEqual([`x-${failing.id}`]);

    await fixture('link-reads');
    await fixture('store-charged-at-lookup');
    const before = await storeUsed('2026-10-24');
    expect((await retry(failing.id)).value).toEqual({ action: 'updated', id: `x-${failing.id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(1);
    expect(await fixture('store-charged-at-lookup')).toEqual([before + 1]);
    expect(await imageOf(failing.id)).toBe(IMAGE);
    expect(await check(failing.args.link_url)).toEqual({ at: '2026-10-24T02:00:00Z', failures: 0 });
    expect(await retryList(4)).toEqual([]);

    // Nothing to read for an item that has its image, or whose page answered without one.
    expect((await retry(shown.id)).value).toEqual({ action: 'unchanged', id: `x-${shown.id}`, warnings: [] });
    expect((await retry(plain.id)).value).toEqual({ action: 'unchanged', id: `x-${plain.id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(0);
    expect(await tool('news_retry_image', { id: 'x-1999999999999999999' }))
      .toMatchObject({ isError: true, value: { errors: ['id: no published item x-1999999999999999999'] } });
  });

  it('news_retry_image keeps the wait and asks nothing once the store budget is spent', async () => {
    await at('2026-10-24T03:00:00Z');
    const { id, args } = await item('2026-10-24T02:40:00Z', 2104, 'https://store.vspo.jp/products/routine-3');
    await fixture('store', 403);
    expect((await tool('news_publish', args)).value.action).toBe('created');
    await fixture('link-reads');
    expect((await retry(id)).value).toEqual({ action: 'unchanged', id: `x-${id}`, warnings: [cooling('2026-10-24T03:00:00Z', '2026-10-24T04:00:00Z')] });
    expect(await fixture('link-reads')).toBe(0);
    await at('2026-10-24T04:00:00Z');
    expect((await retry(id)).value).toEqual({ action: 'unchanged', id: `x-${id}`, warnings: [failed('store answered 403', '2026-10-24T06:00:00Z')] });
    expect(await fixture('link-reads')).toBe(1);

    await at('2026-10-24T06:00:00Z');
    expect(await retryList(2)).toEqual([`x-${id}`]);
    expect(await sql('NEWS_DB', "UPDATE news_call_budget SET used = 30 WHERE kind = 'store' AND day = '2026-10-24'")).toEqual({ ok: true });
    expect(await retryList(2)).toEqual([]);
    expect((await retry(id)).value).toEqual({ action: 'unchanged', id: `x-${id}`, warnings: [spent('2026-10-24T15:00:00Z')] });
    expect(await fixture('link-reads')).toBe(0);
    expect(await check(args.link_url)).toEqual({ at: '2026-10-24T04:00:00Z', failures: 2 });
  });

  it('writes no image to an item that changed while its page was read', async () => {
    await at('2026-10-25T01:00:00Z');
    const { id, args } = await item('2026-10-25T00:30:00Z', 2105, 'https://store.vspo.jp/products/routine-4');
    await fixture('store', 403);
    expect((await tool('news_publish', args)).value.action).toBe('created');
    await at('2026-10-25T02:00:00Z');
    await fixture('store', 'ok');
    await fixture('link-reads');
    // The item is withdrawn right after the retry read it.
    await fixture('interleave', { when: 'item-read', name: 'news_withdraw', args: { id: `x-${id}`, reason: 'withdrawn mid-retry' } });
    const outer = await retry(id);
    expect(await fixture('nested')).toEqual([{ action: 'withdrawn', id: `x-${id}` }]);
    expect(outer).toMatchObject({ isError: true, value: { errors: [`id: x-${id} changed while its page was read; nothing was written`] } });
    expect(await fixture('link-reads')).toBe(1);
    expect(await fixture('first', { sql: 'SELECT status, link_image_url AS image FROM news_item WHERE id = ?1', params: [`x-${id}`] }))
      .toEqual({ status: 'withdrawn', image: null });
  });

  // GPT-6 Pro round 1 on #1440: a read is identified by a token, not its second; an image the page
  // gave is kept until an item stores it; reads belong to the page, not to a provisional item ID.
  it('does not let an earlier read that found no image settle a later read that failed', async () => {
    await at('2026-10-26T01:00:00Z');
    const { id, args } = await item('2026-10-26T00:30:00Z', 2201, 'https://store.vspo.jp/products/overlap-1');
    await fixture('store', 403);
    expect((await tool('news_publish', args)).value.action).toBe('created');
    await at('2026-10-26T02:00:00Z');
    // A due re-send reads the page; while it waits, an update to the same item reads it again and fails.
    await fixture('store-queue', ['none', 403]);
    await fixture('during-lookup', { args: { ...args, importance: 1 } });
    await fixture('link-reads');
    const resent = await tool('news_publish', args);
    expect(await fixture('nested')).toEqual([{ action: 'updated', id: `x-${id}`, warnings: [failed('store answered 403', '2026-10-26T06:00:00Z')] }]);
    expect(resent.value).toMatchObject({ id: `x-${id}`, warnings: ['link_url: that page has no preview image'] });
    expect(await fixture('link-reads')).toBe(2);
    // The later read failed, so the page is still read again when its wait is over.
    expect(await check(args.link_url)).toEqual({ at: '2026-10-26T02:00:00Z', failures: 3 });
    await at('2026-10-26T06:00:00Z');
    await fixture('store', 'ok');
    expect((await tool('news_publish', { ...args, importance: 1 })).value).toEqual({ action: 'updated', id: `x-${id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(1);
    expect(await imageOf(id)).toBe(IMAGE);
  });

  it('keeps an image the page gave when its write fails, and stores it later without asking the store again', async () => {
    await at('2026-10-26T07:00:00Z');
    const { id, args } = await item('2026-10-26T06:30:00Z', 2202, 'https://store.vspo.jp/products/kept-image');
    await fixture('store', 403);
    expect((await tool('news_publish', args)).value.action).toBe('created');
    // Three failed reads, the waits kept; the fourth read finds the image.
    await at('2026-10-26T08:00:00Z');
    expect((await retry(id)).value.warnings).toEqual([failed('store answered 403', '2026-10-26T10:00:00Z')]);
    await at('2026-10-26T10:00:00Z');
    expect((await retry(id)).value.warnings).toEqual([failed('store answered 403', '2026-10-26T14:00:00Z')]);
    await at('2026-10-26T14:00:00Z');
    await fixture('store', 'ok');
    // While the store answers, another write changes the item, so this image write fails.
    await fixture('store-queue', ['ok', 403]);
    await fixture('during-lookup', { args: { ...args, importance: 1 } });
    await fixture('link-reads');
    const lost = await retry(id);
    expect(lost).toMatchObject({ isError: true, value: { errors: [`id: x-${id} changed while its page was read; nothing was written`] } });
    expect(await imageOf(id)).toBeNull();
    expect(await candidate(args.link_url)).toBe(IMAGE);
    expect(await fixture('link-reads')).toBe(2);
    // The next day the routine lists it again, and the image is written without a store read.
    await at('2026-10-27T01:00:00Z');
    const before = await storeUsed('2026-10-27');
    expect(await retryList(2)).toEqual([`x-${id}`]);
    expect((await retry(id)).value).toEqual({ action: 'updated', id: `x-${id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(0);
    expect(await storeUsed('2026-10-27')).toBe(before);
    expect(await imageOf(id)).toBe(IMAGE);
  });

  for (const [answer, warnings] of [[403, [cooling('2026-10-27T03:00:00Z', '2026-10-27T04:00:00Z')]], ['none', []]]) {
    it(`keeps a read's state when a conflict retry moves the publish to another item (${answer})`, async () => {
      await at('2026-10-27T03:00:00Z');
      const seq = answer === 403 ? 2210 : 2220;
      const [a, b, c] = [snow('2026-10-27T02:00:00Z', seq), snow('2026-10-27T02:10:00Z', seq + 1), snow('2026-10-27T02:20:00Z', seq + 2)];
      await fixture('authors', { [a]: 'Vspo77', [b]: 'Vspo77', [c]: 'Vspo77' });
      const link = `https://store.vspo.jp/products/moved-${seq}`;
      const publishA = { ...base, kind: 'merch', summary: { en: `moved ${seq}` }, link_url: link, sources: [url(a), url(c)] };
      // While A reads the store, B claims post c, so A's write conflicts and A merges into B's item.
      await fixture('store-queue', [answer]);
      await fixture('during-lookup', { args: { ...base, kind: 'merch', summary: { en: `owner ${seq}` }, sources: [url(b), url(c)] } });
      await fixture('link-reads');
      expect((await tool('news_publish', publishA)).value).toMatchObject({ action: 'updated', id: `x-${b}` });
      expect(await fixture('nested')).toEqual([{ action: 'created', id: `x-${b}`, warnings: [] }]);
      expect(await fixture('link-reads')).toBe(1);
      // A second later the same publish neither reads the page again nor is charged.
      await at('2026-10-27T03:00:01Z');
      const day = '2026-10-27';
      const used = await storeUsed(day);
      expect((await tool('news_publish', publishA)).value).toEqual({ action: 'unchanged', id: `x-${b}`, warnings });
      expect(await fixture('link-reads')).toBe(0);
      expect(await storeUsed(day)).toBe(used);
    });
  }

  // GPT-6 Pro round 2 on #1440: an image another read recorded stays available until an item stores
  // it, whatever a later read answers or however many failures it counts.
  const recordImage = (link) => ({ sql: 'UPDATE news_link_check SET failures = 0, image = ?2 WHERE link_url = ?1', params: [link, IMAGE] });

  it('keeps an image another read recorded when a later read of the page finds none', async () => {
    await at('2026-10-28T01:00:00Z');
    const { id, args } = await item('2026-10-28T00:30:00Z', 2301, 'https://store.vspo.jp/products/kept-past-none');
    await fixture('store', 403);
    expect((await tool('news_publish', args)).value.action).toBe('created');
    // An update reads the page; while it waits, another read records the image; then this read finds none.
    await fixture('store-queue', ['none']);
    await fixture('during-lookup', recordImage(args.link_url));
    await fixture('link-reads');
    expect((await tool('news_publish', { ...args, importance: 1 })).value)
      .toEqual({ action: 'updated', id: `x-${id}`, warnings: ['link_url: that page has no preview image'] });
    expect(await fixture('link-reads')).toBe(1);
    expect(await candidate(args.link_url)).toBe(IMAGE);
    // The kept image is listed and stored without another store read.
    expect(await retryList(2)).toEqual([`x-${id}`]);
    expect((await retry(id)).value).toEqual({ action: 'updated', id: `x-${id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(0);
    expect(await imageOf(id)).toBe(IMAGE);
  });

  it('uses a kept image even after a later read counted a failure', async () => {
    await at('2026-10-28T03:00:00Z');
    const { id, args } = await item('2026-10-28T02:30:00Z', 2302, 'https://store.vspo.jp/products/kept-past-failure');
    await fixture('store', 403);
    expect((await tool('news_publish', args)).value.action).toBe('created');
    // An update reads the page's state; another read then records the image; this read still goes out and fails.
    await fixture('interleave', { when: 'link-read', ...recordImage(args.link_url) });
    await fixture('link-reads');
    expect((await tool('news_publish', { ...args, importance: 1 })).value).toMatchObject({ action: 'updated', id: `x-${id}` });
    expect(await fixture('link-reads')).toBe(1);
    expect(await check(args.link_url)).toMatchObject({ failures: 1 });
    expect(await candidate(args.link_url)).toBe(IMAGE);
    // At once, inside the failed read's wait and with no store lookup left: listed, and stored
    // without a store read.
    expect(await sql('NEWS_DB', "UPDATE news_call_budget SET used = 30 WHERE kind = 'store' AND day = '2026-10-28'")).toEqual({ ok: true });
    expect(await retryList(2)).toEqual([`x-${id}`]);
    expect((await retry(id)).value).toEqual({ action: 'updated', id: `x-${id}`, warnings: [] });
    expect(await fixture('link-reads')).toBe(0);
    expect(await imageOf(id)).toBe(IMAGE);
  });
});
