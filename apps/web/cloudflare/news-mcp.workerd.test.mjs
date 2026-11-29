// @vitest-environment node
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newsMigrations } from './news-migrations.testlib.mjs';

const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire('miniflare');
const { build } = wranglerRequire('esbuild');

const TOKEN = 'n'.repeat(48);
const ORIGIN = 'https://staging.vspodex.app';
// Real posts from the 2026-10-08 dry run. The fixture's oEmbed answers with
// these authors; one is deliberately a fan account behind an @Vspo77 URL.
const AUTHORS = {
  '2103353967501791699': 'beni_yakumo',
  '2106300724980408707': 'Vspo77',
  '2108120223857684787': 'Vspo77',
  '2108021606245421436': 'GiGO_m_natori',
  '2107789284493393969': 'Vspo77',
  '2107757840760738134': 'Xross_Stars',
  '2107403342922338325': 'Vspo77',
  '2107395536978677791': 'Hanabi_Choya',
  '2104737933614055867': 'VSPO_EN',
  '2107410542428106810': 'some_fan',
  // Post media from X's embed JSON (MEDIA below).
  '2106323387337388167': 'Vspo77',
  '2107765497110638745': 'GENDA_GiGO',
  '2107900000000000005': 'GALLERIA_GM',
  '2105000000000000003': 'Vspo77',
  '2108000000000000001': 'Vspo77',
  '2107000000000000009': 'Vspo77',
  '2107900000000000017': 'GALLERIA_GM',
  '2107900000000000019': 'GALLERIA_GM',
  '2107900000000000021': 'GALLERIA_GM',
  '2107000000000000023': 'Vspo77',
  // Picture state across operations (review round 1).
  '2107900000000000031': 'GALLERIA_GM',
  '2108000000000000081': 'Vspo77',
  '2107900000000000033': 'GALLERIA_GM',
  '2107900000000000035': 'GALLERIA_GM',
  '2107900000000000037': 'GALLERIA_GM',
  '2107900000000000039': 'GALLERIA_GM',
  '2105000000000000043': 'Vspo77',
  '2107900000000000045': 'GALLERIA_GM',
  '2105000000000000047': 'Vspo77',
  '2107900000000000049': 'GALLERIA_GM',
  '2107900000000000051': 'GALLERIA_GM',
  '2106000000000000053': 'Vspo77',
  // Review round 2.
  '2107900000000000059': 'GALLERIA_GM',
  '2105000000000000055': 'Vspo77',
  '2107900000000000063': 'GALLERIA_GM',
  '2108000000000000067': 'Vspo77',
  '2107900000000000065': 'GALLERIA_GM',
  '2108000000000000069': 'Vspo77',
  '2107900000000000073': 'GALLERIA_GM',
  '2108000000000000075': 'Vspo77',
  // Review round 3.
  '2107900000000000083': 'GALLERIA_GM',
  '2107900000000000085': 'GALLERIA_GM',
  '2107900000000000087': 'GALLERIA_GM',
  '2107900000000000089': 'GALLERIA_GM',
  '2108000000000000091': 'Vspo77',
  '2107950000000000093': 'GALLERIA_GM',
  '2107950000000000095': 'GALLERIA_GM',
  '2107950000000000097': 'GALLERIA_GM',
  '2107950000000000099': 'GALLERIA_GM',
  '2107950000000000101': 'GALLERIA_GM',
  '2107950000000000103': 'GALLERIA_GM',
  // Event and ticket pages, and link-out streams (2026-10-09).
  '2107980000000000201': 'Vspo77',
  '2107980000000000203': 'Vspo77',
  '2107980000000000205': 'Vspo77',
  '2107980000000000207': 'Vspo77',
  // Review round 4.
  '2107960000000000105': 'GALLERIA_GM',
  '2107960000000000107': 'GALLERIA_GM',
  '2107970000000000109': 'GALLERIA_GM',
  '2107970000000000111': 'GALLERIA_GM',
};
const UNAVAILABLE = '2105960989938315483';
const STORE = 'https://store.vspo.jp/en/products/vspo-look-clip-kaigidesu-tee';
const STORE_IMAGE = 'https://store.vspo.jp/cdn/shop/files/1_kai.png?v=1790576685&width=960';
const EVENT = 'https://event.vspo.jp/vspo-festival-2025/';
const EVENT_IMAGE = 'https://event.vspo.jp/vspo-festival-2025/assets/images/common/ogp.jpg';
const TICKETS = 'https://vspo.zaiko.io/e/tachibanahinano-p';
const TICKETS_IMAGE = 'https://media.zaiko.io/zaiko/pf_1/1_4bapudc3tx5k8ob80we2c';
// What the fixture's store pages answer: an image, no image, or an error.
const LINK_IMAGES = {
  [STORE]: STORE_IMAGE,
  'https://store.vspo.jp/en/products/no-preview': null,
  // An image the column refuses (a dot segment), as if the parser had let it through.
  'https://store.vspo.jp/en/products/bad-image': 'https://store.vspo.jp/cdn/shop/files/a/../b.png?width=960',
  // Official event details and tickets, as a Worker read them on 2026-10-09.
  [EVENT]: EVENT_IMAGE,
  [TICKETS]: TICKETS_IMAGE,
};
// What X's embed JSON gives each post (lib/news/x-media.ts): its first attachment (or the quoted
// post's) and its author's picture. One post's read fails until /fixture/media-up.
const VIDEO_STILL = 'https://pbs.twimg.com/amplify_video_thumb/2105925266916925440/img/zECJKSs7mP-P8_Px.jpg';
const QUOTED_PHOTO = 'https://pbs.twimg.com/media/HR67whSaEAA4A5f.jpg';
const LATER_PHOTO = 'https://pbs.twimg.com/media/HTnAC7LbQAAhIec.jpg';
const VSPO_AVATAR = 'https://pbs.twimg.com/profile_images/1609136052459155457/d7d0d8FR_400x400.jpg';
const GALLERIA_AVATAR = 'https://pbs.twimg.com/profile_images/2105209892588154880/MiWTDe-q_400x400.jpg';
const X_DOWN = '2108000000000000001';
// Related posts a caller may name in image_from: GALLERIA's own earlier post, an official one, a fan's.
const GALLERIA_PC = 'https://pbs.twimg.com/media/GALLERIA-PC.jpg';
const OFFICIAL_PHOTO = 'https://pbs.twimg.com/media/OFFICIAL-PHOTO.jpg';
const OWN_PHOTO = 'https://pbs.twimg.com/media/OWN-PHOTO.jpg';
const own = (image, avatar, author) => ({ image, avatar, author, media: image ? [image] : [] });
const MEDIA = {
  '2106323387337388167': { ...own(VIDEO_STILL, VSPO_AVATAR, 'Vspo77'), media: [VIDEO_STILL, LATER_PHOTO] },
  '2107765497110638745': { image: QUOTED_PHOTO, avatar: 'https://pbs.twimg.com/profile_images/1909824457981698048/vuBraVmp_400x400.jpg', author: 'GENDA_GiGO', media: [] },
  '2107900000000000005': own(null, GALLERIA_AVATAR, 'GALLERIA_GM'),
  '2105000000000000003': own(LATER_PHOTO, VSPO_AVATAR, 'Vspo77'),
  [X_DOWN]: own(LATER_PHOTO, VSPO_AVATAR, 'Vspo77'),
  '2107000000000000009': own(LATER_PHOTO, VSPO_AVATAR, 'Vspo77'),
  '2107900000000000017': own(null, GALLERIA_AVATAR, 'GALLERIA_GM'),
  '2107900000000000019': own(null, GALLERIA_AVATAR, 'GALLERIA_GM'),
  '2107900000000000021': own(null, GALLERIA_AVATAR, 'GALLERIA_GM'),
  '2107000000000000023': own(OWN_PHOTO, VSPO_AVATAR, 'Vspo77'),
  '2100000000000000013': own(GALLERIA_PC, GALLERIA_AVATAR, 'GALLERIA_GM'),
  '2100000000000000007': own(OFFICIAL_PHOTO, VSPO_AVATAR, 'Vspo77'),
  '2100000000000000011': own('https://pbs.twimg.com/media/FAN-ART.jpg', null, 'random_fan'),
  '2107900000000000031': own(null, GALLERIA_AVATAR, 'GALLERIA_GM'),
  '2108000000000000081': own('https://pbs.twimg.com/media/PHOTO-41.jpg', VSPO_AVATAR, 'Vspo77'),
  '2107900000000000039': own(null, GALLERIA_AVATAR, 'GALLERIA_GM'),
  '2105000000000000043': own('https://pbs.twimg.com/media/PHOTO-43.jpg', VSPO_AVATAR, 'Vspo77'),
  '2107900000000000045': own(null, GALLERIA_AVATAR, 'GALLERIA_GM'),
  '2105000000000000047': own('https://pbs.twimg.com/media/PHOTO-47.jpg', VSPO_AVATAR, 'Vspo77'),
  '2107900000000000049': own(null, GALLERIA_AVATAR, 'GALLERIA_GM'),
  '2107900000000000051': own(null, GALLERIA_AVATAR, 'GALLERIA_GM'),
  '2106000000000000053': own(null, VSPO_AVATAR, 'Vspo77'),
  '2107900000000000059': own(null, GALLERIA_AVATAR, 'GALLERIA_GM'),
  '2105000000000000055': own('https://pbs.twimg.com/media/PHOTO-55.jpg', VSPO_AVATAR, 'Vspo77'),
  '2107900000000000065': own('https://pbs.twimg.com/media/OWN-65.jpg', GALLERIA_AVATAR, 'GALLERIA_GM'),
  '2107980000000000201': own(LATER_PHOTO, VSPO_AVATAR, 'Vspo77'),
  '2107980000000000203': own(LATER_PHOTO, VSPO_AVATAR, 'Vspo77'),
  '2107980000000000205': own('https://pbs.twimg.com/media/OWN-205.jpg', VSPO_AVATAR, 'Vspo77'),
  '2107980000000000207': own(null, VSPO_AVATAR, 'Vspo77'),
};

let mf;
let rpcId = 0;
const call = (body, { token = TOKEN, headers = {}, method = 'POST' } = {}) => mf.dispatchFetch(`${ORIGIN}/api/news/mcp`, {
  method,
  body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
});
const rpc = async (method, params) => (await call({ jsonrpc: '2.0', id: ++rpcId, method, params })).json();
const tool = async (name, args) => {
  const reply = await rpc('tools/call', { name, arguments: args });
  return { isError: reply.result?.isError === true, value: JSON.parse(reply.result.content[0].text), reply };
};
const feed = async () => (await mf.dispatchFetch(`${ORIGIN}/fixture/feed`)).json();
const linkCalls = async () => (await mf.dispatchFetch(`${ORIGIN}/fixture/link-calls`)).json();
const reviewCalls = async () => (await mf.dispatchFetch(`${ORIGIN}/fixture/review-calls`)).json();
const mediaCalls = async () => (await mf.dispatchFetch(`${ORIGIN}/fixture/media-calls`)).json();
/** What the Gemini stand-in returns for a draft: every language filled. */
const filled = (text) => ({ ja: text.ja ?? text.en, en: text.en ?? text.ja, 'zh-Hant': text['zh-Hant'] ?? `繁:${text.ja ?? text.en}`, 'zh-Hans': text['zh-Hans'] ?? `简:${text.ja ?? text.en}` });
const post = (id) => `https://x.com/${AUTHORS[id] ?? 'Vspo77'}/status/${id}`;
const beni = {
  kind: 'merch',
  importance: 2,
  title: { ja: '八雲べに 誕生日記念グッズ 受注販売', en: 'Beni Yakumo birthday merch pre-orders' },
  summary: { en: 'Orders run until Oct 9, 23:59 JST.' },
  members: ['八雲べに', 'Nobody'],
  ends_at: '2026-10-09T23:59:00+09:00',
  sources: [post('2106300724980408707'), { url: post('2103353967501791699') }],
  image_url: 'https://pbs.twimg.com/media/HTDyQG6acAAY12k.jpg',
};

beforeAll(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      contents: `import { handleNewsMcp } from './news-mcp.ts';
        import { readNewsFeed } from '../lib/news/read.ts';
        const AUTHORS = ${JSON.stringify(AUTHORS)};
        const LINK_IMAGES = ${JSON.stringify(LINK_IMAGES)};
        const MEDIA = ${JSON.stringify(MEDIA)};
        let mediaCalls = [];
        let xDown = true;
        // Runtime answers per post ('fail' throws), and a competing write run while one post is read.
        let mediaOverride = {};
        let competeOn = null;
        let currentEnv = null;
        let clock = Date.parse('2026-10-08T13:00:00Z');
        const counts = {};
        let linkCalls = [];
        // Gemini stand-in: fills missing languages, fails or breaks the rules on cue.
        let reviewCalls = [];
        const fill = (text) => ({ ja: text.ja ?? text.en, en: text.en ?? text.ja, 'zh-Hant': text['zh-Hant'] ?? '繁:' + (text.ja ?? text.en), 'zh-Hans': text['zh-Hans'] ?? '简:' + (text.ja ?? text.en) });
        const reviewWording = async (env, draft) => {
          reviewCalls.push(draft);
          if ((draft.title.en ?? '').includes('REVIEW-DOWN')) throw new Error('gemini down');
          if ((draft.title.en ?? '').includes('REVIEW-LINK')) return { title: fill(draft.title), summary: { ...fill(draft.summary), en: 'see https://x.com' } };
          // Simplifies a member's kanji in zh-Hans, as a live review once did (紡 → 纺).
          if ((draft.title.en ?? '').includes('REVIEW-NAME')) { const t = fill(draft.title); return { title: { ...t, 'zh-Hans': t['zh-Hans'].replace('八雲べに', '八云べに') }, summary: fill(draft.summary) }; }
          return { title: fill(draft.title), summary: fill(draft.summary) };
        };
        const deps = {
          reviewWording,
          now: () => new Date(clock),
          postAuthor: async (handle, id) => { if (id === '${UNAVAILABLE}') throw new Error('oembed down'); return AUTHORS[id] ?? null; },
          linkImage: async (url) => {
            linkCalls.push(url);
            if (!(url in LINK_IMAGES)) throw new Error('store unreachable');
            return LINK_IMAGES[url];
          },
          roster: async () => [{ slug: 'yakumo-beni', names: ['八雲べに', 'Yakumo Beni'], xHandles: ['beni_yakumo'] }],
          postMedia: async (id) => {
            mediaCalls.push(id);
            if (id === '${X_DOWN}' && xDown) throw new Error('syndication down');
            if (competeOn && competeOn.id === id) {
              // Another publish adds this post to the item and commits first: keeping its picture, or clearing it.
              const c = competeOn;
              competeOn = null;
              const db = currentEnv.NEWS_DB;
              await db.batch([
                db.prepare("INSERT INTO news_source (status_id, item_id, handle, posted_at, official) VALUES (?1, ?2, 'Vspo77', '2026-09-29T18:21:23Z', 1)").bind(id, c.item),
                c.clear
                  ? db.prepare("UPDATE news_item SET revision = revision + 1, image_url = NULL, image_origin = 'cleared', "
                      + 'media_after = (SELECT max(posted_at) FROM news_source WHERE item_id = ?1) WHERE id = ?1').bind(c.item)
                  : db.prepare('UPDATE news_item SET revision = revision + 1 WHERE id = ?1').bind(c.item),
              ]);
            }
            if (id in mediaOverride) {
              if (mediaOverride[id] === 'fail') throw new Error('syndication down');
              return mediaOverride[id];
            }
            return MEDIA[id] ?? null;
          },
        };
        export default { async fetch(request, env) {
          currentEnv = env;
          const path = new URL(request.url).pathname;
          if (path === '/fixture/clock') { clock = Date.parse(await request.text()); return new Response('ok'); }
          if (path === '/fixture/feed') return Response.json(await readNewsFeed(env.NEWS_DB, new Date(clock)));
          if (path === '/fixture/link-calls') { const calls = linkCalls; linkCalls = []; return Response.json(calls); }
          if (path === '/fixture/review-calls') { const calls = reviewCalls; reviewCalls = []; return Response.json(calls); }
          if (path === '/fixture/media-calls') { const calls = mediaCalls; mediaCalls = []; return Response.json(calls); }
          if (path === '/fixture/media-up') { xDown = false; return new Response('ok'); }
          if (path === '/fixture/media-set') { Object.assign(mediaOverride, await request.json()); return new Response('ok'); }
          if (path === '/fixture/compete') { competeOn = await request.json(); return new Response('ok'); }
          if (path === '/fixture/sql') { const { sql, binds } = await request.json(); await env.NEWS_DB.prepare(sql).bind(...binds).run(); return new Response('ok'); }
          if (path === '/fixture/no-token') return handleNewsMcp(request, { NEWS_DB: env.NEWS_DB }, deps);
          if (path === '/fixture/limited') {
            // A two-request-per-client limiter, counted per key.
            const NEWS_MCP_RATE_LIMITER = { async limit({ key }) { counts[key] = (counts[key] ?? 0) + 1; return { success: counts[key] <= 2 }; } };
            return handleNewsMcp(request, { ...env, NEWS_MCP_RATE_LIMITER }, deps);
          }
          return handleNewsMcp(request, env, deps);
        }};`,
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
  });
  mf = new Miniflare({ ...convertV4MiniflareOptions({
    cf: false,
    workers: [{ name: 'news-mcp-test', modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-09-01',
      d1Databases: { NEWS_DB: 'news-local-test' }, bindings: { NEWS_MCP_TOKEN: TOKEN } }],
  }), telemetry: { enabled: false } });
  const db = await mf.getD1Database('NEWS_DB');
  for (const statement of newsMigrations()) await db.exec(statement);
}, 60_000);
afterAll(async () => { await mf?.dispose(); });

describe('transport', () => {
  it('refuses without a configured token, a matching bearer, or with a browser Origin', async () => {
    expect((await mf.dispatchFetch(`${ORIGIN}/fixture/no-token`, { method: 'POST', body: '{}' })).status).toBe(503);
    expect((await call({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'x'.repeat(48) })).status).toBe(401);
    expect((await call({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { origin: ORIGIN } })).status).toBe(403);
    expect((await call(undefined, { method: 'GET' })).status).toBe(405);
    expect((await call({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await call(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(17000) }))).status).toBe(413);
    expect((await call('{not json')).status).toBe(400);
  });

  it('throttles each client before checking the token, so guesses and floods stop early', async () => {
    const hit = (ip, token) => mf.dispatchFetch(`${ORIGIN}/fixture/limited`, {
      method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'cf-connecting-ip': ip },
    });
    const guesses = [];
    for (let i = 0; i < 3; i++) guesses.push((await hit('203.0.113.7', 'g'.repeat(48))).status);
    expect(guesses).toEqual([401, 401, 429]);
    // Another client keeps its own allowance, and a valid token is admitted.
    expect((await hit('203.0.113.8', TOKEN)).status).toBe(200);
  });

  it('speaks MCP: initialize, initialized notification, ping and tools/list', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'grok', version: '1' } });
    expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'vspodex-news' } });
    expect((await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await rpc('ping')).result).toEqual({});
    const list = await rpc('tools/list');
    expect(list.result.tools.map((t) => t.name)).toEqual(['news_context', 'news_publish', 'news_withdraw', 'news_retry_image', 'news_roster']);
    expect(list.result.tools.every((t) => t.inputSchema?.type === 'object')).toBe(true);
    expect((await rpc('resources/list')).error.code).toBe(-32601);
  });
});

describe('tools', () => {
  it('starts empty with the full budget and the roster', async () => {
    const { value } = await tool('news_context', {});
    expect(value).toMatchObject({ items: [], budget: { reviews: 60, store: 30 }, roster: [{ slug: 'yakumo-beni' }] });
  });

  it('publishes a verified item and the page feed reads it back', async () => {
    const { isError, value } = await tool('news_publish', beni);
    expect(isError).toBe(false);
    expect(value).toEqual({ action: 'created', id: 'x-2103353967501791699', warnings: ['unknown member dropped: Nobody'] });
    const [item, ...rest] = await feed();
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      id: 'x-2103353967501791699', kind: 'merch', members: ['yakumo-beni'], endsAt: '2026-10-09T14:59:00Z', lastPostedAt: '2026-10-03T08:30:00Z',
      title: filled(beni.title), summary: filled(beni.summary), imageUrl: beni.image_url, streamRef: null,
    });
    // Gemini saw the draft with the members' names, the dates and which languages were just written.
    expect(await reviewCalls()).toEqual([{
      kind: 'merch', startsAt: null, endsAt: '2026-10-09T14:59:00Z', members: [{ slug: 'yakumo-beni', ja: '八雲べに', en: 'Yakumo Beni' }],
      title: beni.title, summary: beni.summary, fresh: { title: ['en', 'ja'], summary: ['en'] },
    }]);
    expect(item.sources.map((s) => [s.handle, s.official])).toEqual([['beni_yakumo', true], ['Vspo77', true]]);
  });

  it('does not rewrite or charge an identical re-publish', async () => {
    const { value } = await tool('news_publish', beni);
    expect(value).toEqual({ action: 'unchanged', id: 'x-2103353967501791699', warnings: ['unknown member dropped: Nobody'] });
    expect((await tool('news_context', {})).value.budget).toEqual({ reviews: 59, store: 30 });
    // The same draft is not reviewed again.
    expect(await reviewCalls()).toEqual([]);
  });

  it('merges a follow-up post into the same item instead of duplicating it', async () => {
    const { value } = await tool('news_publish', {
      ...beni, summary: { en: 'Last day: orders close tonight.' }, image_url: null, sources: [post('2108120223857684787'), post('2106300724980408707')],
    });
    expect(value.action).toBe('updated');
    const items = await feed();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ summary: { en: 'Last day: orders close tonight.' }, imageUrl: beni.image_url, lastPostedAt: '2026-10-08T09:00:03Z' });
    // Only the English summary was just written; the other languages are older and Gemini is told so.
    expect((await reviewCalls()).map((d) => d.fresh)).toEqual([{ title: ['en', 'ja'], summary: ['en'] }]);
    expect(items[0].sources).toHaveLength(3);
  });

  it('records the verified author, not the handle in the URL, and refuses a spoofed importance 3', async () => {
    const spoof = { ...beni, importance: 3, members: [], ends_at: null, sources: ['https://x.com/Vspo77/status/2107410542428106810'] };
    const refused = await tool('news_publish', spoof);
    expect(refused.isError).toBe(true);
    expect(refused.value.errors).toEqual(['importance 3 needs an official VSPO or member source (verified author @some_fan)']);
    const ok = await tool('news_publish', { ...spoof, importance: 1 });
    expect(ok.value.action).toBe('created');
    const stored = (await feed()).find((i) => i.id === 'x-2107410542428106810');
    expect(stored.sources).toEqual([{ statusId: '2107410542428106810', handle: 'some_fan', postedAt: '2026-10-06T10:00:01Z', official: false }]);
  });

  it('writes nothing when a post is missing or X cannot confirm it', async () => {
    const missing = await tool('news_publish', { ...beni, sources: ['https://x.com/Vspo77/status/2107000000000000000'] });
    expect(missing).toMatchObject({ isError: true, value: { errors: ['sources: post 2107000000000000000 not found on X'] } });
    const down = await tool('news_publish', { ...beni, sources: [`https://x.com/Vspo77/status/${UNAVAILABLE}`] });
    expect(down).toMatchObject({ isError: true, value: { errors: ['sources: X could not confirm the post now; retry next run'] } });
    expect(await feed()).toHaveLength(2);
  });

  it('returns validation errors without writing', async () => {
    const { isError, value } = await tool('news_publish', { ...beni, title: { en: '<b>x</b>' } });
    expect(isError).toBe(true);
    expect(value.errors).toContain('title.en: plain text only (no HTML or links)');
  });

  it('has no write cap: no hourly or daily limit on publishing (owner, launch 2026-10-09)', async () => {
    const ids = ['2108021606245421436', '2107789284493393969', '2107757840760738134', '2107403342922338325', '2107395536978677791'];
    const results = [];
    for (const id of ids) results.push(await tool('news_publish', { ...beni, members: [], ends_at: null, sources: [post(id)] }));
    // Three writes already used this hour (created, merged, the honest fan post), then five more.
    expect(results.map((r) => r.isError)).toEqual([false, false, false, false, false]);
    // Only the paid outbound calls are counted: Gemini reviews and store lookups.
    expect(Object.keys((await tool('news_context', {})).value.budget).sort()).toEqual(['reviews', 'store']);
  });

  it('withdraws an item, which leaves the feed', async () => {
    const { value } = await tool('news_withdraw', { id: 'x-2107410542428106810', reason: 'Fan post, not official news' });
    expect(value).toEqual({ action: 'withdrawn', id: 'x-2107410542428106810' });
    expect((await feed()).some((i) => i.id === 'x-2107410542428106810')).toBe(false);
    const again = await tool('news_withdraw', { id: 'x-2107410542428106810', reason: 'again' });
    expect(again).toMatchObject({ isError: true, value: { errors: ['id: no published item x-2107410542428106810'] } });
  });

  it('lists recent items in news_context for deduplication', async () => {
    const { value } = await tool('news_context', { limit: 3 });
    expect(value.items).toHaveLength(3);
    expect(value.items[0]).toEqual(expect.objectContaining({ id: expect.stringMatching(/^x-/), status: 'published', sources: expect.any(Array) }));
  });
});

describe('linked store pages', () => {
  const item = { ...beni, members: [], ends_at: null, sources: [post('2107789284493393969')] };
  const imageOf = async (id) => (await feed()).find((i) => i.id === `x-${id}`)?.imageUrl;

  it("shows the store page's preview image ahead of the post's own media", async () => {
    await linkCalls();
    const { value } = await tool('news_publish', { ...item, link_url: `${STORE}?utm_source=x` });
    expect(value).toEqual({ action: 'updated', id: 'x-2107789284493393969', warnings: [] });
    expect(await linkCalls()).toEqual([STORE]);
    expect(await imageOf('2107789284493393969')).toBe(STORE_IMAGE);
  });

  it('does not read the page again, or charge, for an identical re-publish or one that omits the link', async () => {
    const before = (await tool('news_context', {})).value.budget;
    expect((await tool('news_publish', { ...item, link_url: STORE })).value.action).toBe('unchanged');
    expect((await tool('news_publish', item)).value.action).toBe('unchanged');
    expect(await linkCalls()).toEqual([]);
    expect((await tool('news_context', {})).value.budget).toEqual(before);
  });

  it('keeps the link and the post media when the page cannot be read, and reads it again only after a cooldown or with a later write', async () => {
    const down = { ...beni, members: [], ends_at: null, sources: [post('2107757840760738134')], link_url: 'https://store.vspo.jp/en/products/down' };
    const first = await tool('news_publish', down);
    expect(first.value).toEqual({ action: 'updated', id: 'x-2107757840760738134', warnings: [
      'link_url: the page could not be read now (store page unreadable); it can be read again after 2026-10-08T14:00:00Z',
    ] });
    expect(await imageOf('2107757840760738134')).toBe(beni.image_url);
    expect(await linkCalls()).toEqual([down.link_url]);
    // Re-sending the same item inside the cooldown writes nothing and does not reach the store either.
    const before = (await tool('news_context', {})).value.budget;
    expect((await tool('news_publish', down)).value).toEqual({ action: 'unchanged', id: 'x-2107757840760738134', warnings: [
      'link_url: the page could not be read at 2026-10-08T13:00:00Z; it can be read again after 2026-10-08T14:00:00Z',
    ] });
    expect(await linkCalls()).toEqual([]);
    expect((await tool('news_context', {})).value.budget).toEqual(before);
    // An update that writes anyway tries the page again.
    expect((await tool('news_publish', { ...down, summary: { en: 'Orders close tonight.' } })).value.action).toBe('updated');
    expect(await linkCalls()).toEqual([down.link_url]);
  });

  it('says so when the page has no preview image', async () => {
    const plain = { ...beni, members: [], ends_at: null, sources: [post('2107403342922338325')], link_url: 'https://store.vspo.jp/en/products/no-preview' };
    expect((await tool('news_publish', plain)).value.warnings).toEqual(['link_url: that page has no preview image']);
    expect(await linkCalls()).toEqual([plain.link_url]);
    expect(await imageOf('2107403342922338325')).toBe(beni.image_url);
  });

  it("drops the page's image with the link on an explicit clear", async () => {
    expect((await tool('news_publish', { ...item, clear: ['link_url'] })).value.action).toBe('updated');
    expect(await imageOf('2107789284493393969')).toBe(beni.image_url);
  });

  it('publishes without the image when the column refuses it, instead of failing the news', async () => {
    const odd = { ...beni, members: [], ends_at: null, sources: [post('2108021606245421436')], link_url: 'https://store.vspo.jp/en/products/bad-image' };
    const before = (await tool('news_context', {})).value.budget;
    const result = await tool('news_publish', odd);
    expect(result.value).toEqual({ action: 'updated', id: 'x-2108021606245421436', warnings: ['link_url: the page\'s image could not be stored; the post\'s own media is shown'] });
    expect(await imageOf('2108021606245421436')).toBe(beni.image_url);
    // One store lookup charged (the wording is unchanged, so no review), and the post recorded once.
    expect((await tool('news_context', {})).value.budget).toEqual({ ...before, store: before.store - 1 });
    const item = (await feed()).find((i) => i.id === 'x-2108021606245421436');
    expect(item.sources.filter((s) => s.statusId === '2108021606245421436')).toHaveLength(1);
    await linkCalls();
  });

  it('refuses a link to any other site without reading it', async () => {
    await linkCalls();
    const other = await tool('news_publish', { ...item, link_url: 'https://example.com/products/x' });
    expect(other).toMatchObject({ isError: true, value: { errors: ['link_url: a store.vspo.jp, event.vspo.jp or vspo.zaiko.io page only'] } });
    expect(await linkCalls()).toEqual([]);
  });
});

// Failure modes: an official event or ticket page (Grok survey 2026-10-09: at least 44 offline-event
// posts, details on event.vspo.jp and tickets on vspo.zaiko.io) is refused, read outside the store's
// daily cap, or its read failure blames the store; its image or link is lost from the feed.
describe('linked event and ticket pages', () => {
  const imageOf = async (id) => (await feed()).find((i) => i.id === `x-${id}`);

  it("publishes an event page and a ticket page, each read once under the store's daily cap, with its own image", async () => {
    await linkCalls();
    const before = (await tool('news_context', {})).value.budget;
    const event = { ...beni, kind: 'event', members: [], ends_at: null, sources: [post('2107980000000000201')], link_url: `${EVENT}?utm_source=x` };
    expect((await tool('news_publish', event)).value).toMatchObject({ action: 'created', warnings: [] });
    const tickets = { ...beni, kind: 'event', members: [], ends_at: null, sources: [post('2107980000000000203')], link_url: TICKETS };
    expect((await tool('news_publish', tickets)).value).toMatchObject({ action: 'created', warnings: [] });
    expect(await linkCalls()).toEqual([EVENT, TICKETS]);
    expect((await tool('news_context', {})).value.budget.store).toBe(before.store - 2);
    expect(await imageOf('2107980000000000201')).toMatchObject({ imageUrl: EVENT_IMAGE, linkUrl: EVENT });
    expect(await imageOf('2107980000000000203')).toMatchObject({ imageUrl: TICKETS_IMAGE, linkUrl: TICKETS });
  });

  it("names the ticket site, not the store, when its page cannot be read, and keeps the post's own picture", async () => {
    const down = { ...beni, kind: 'event', members: [], ends_at: null, sources: [post('2107980000000000205')], image_url: null, link_url: 'https://vspo.zaiko.io/e/down' };
    const { value } = await tool('news_publish', down);
    expect(value.action).toBe('created');
    expect(value.warnings).toEqual([expect.stringMatching(/^link_url: the page could not be read now \(ticket site page unreadable\); it can be read again after \S+$/)]);
    expect(await imageOf('2107980000000000205')).toMatchObject({ imageUrl: 'https://pbs.twimg.com/media/OWN-205.jpg', linkUrl: 'https://vspo.zaiko.io/e/down' });
    await linkCalls();
  });
});

// Failure modes: a stream announced on TwitCasting, niconico or a Twitch channel (before its VOD
// exists) is refused, stored in a form the page cannot link out to, or loses its earlier value.
describe('link-out streams', () => {
  const ref = async (id) => (await feed()).find((i) => i.id === `x-${id}`)?.streamRef;

  it('stores TwitCasting, niconico and Twitch channel streams as link-out references', async () => {
    const cast = { ...beni, kind: 'stream', members: [], ends_at: null, sources: [post('2107980000000000207')], image_url: null };
    expect((await tool('news_publish', { ...cast, stream_url: 'https://twitcasting.tv/uruha_ichinose/movie/812345678' })).value.action).toBe('created');
    expect(await ref('2107980000000000207')).toBe('twitcasting:uruha_ichinose/movie/812345678');
    expect((await tool('news_publish', { ...cast, stream_url: 'https://live.nicovideo.jp/watch/lv348123456' })).value.action).toBe('updated');
    expect(await ref('2107980000000000207')).toBe('niconico:lv348123456');
    expect((await tool('news_publish', { ...cast, stream_url: 'https://www.twitch.tv/KagaSumire' })).value.action).toBe('updated');
    expect(await ref('2107980000000000207')).toBe('twitch-channel:kagasumire');
    // Leaving it out keeps it; only an explicit clear removes it.
    expect((await tool('news_publish', cast)).value.action).toBe('unchanged');
    expect(await ref('2107980000000000207')).toBe('twitch-channel:kagasumire');
  });

  it('tells the routine which stream and page links it may send', async () => {
    const { tools } = (await rpc('tools/list')).result;
    const props = tools.find((t) => t.name === 'news_publish').inputSchema.properties;
    expect(props.stream_url.description).toMatch(/TwitCasting/);
    expect(props.stream_url.description).toMatch(/niconico/);
    expect(props.stream_url.description).toMatch(/Twitch channel/);
    expect(props.link_url.description).toMatch(/event\.vspo\.jp/);
    expect(props.link_url.description).toMatch(/vspo\.zaiko\.io/);
  });
});

describe('wording review', () => {
  const draft = { ...beni, members: [], ends_at: null, sources: [post('2104737933614055867')] };

  it('writes nothing when the review is unavailable, and says to retry', async () => {
    const before = (await tool('news_context', {})).value.budget;
    const down = await tool('news_publish', { ...draft, title: { en: 'REVIEW-DOWN merch' } });
    expect(down).toMatchObject({ isError: true, value: { errors: ['wording review unavailable now; retry next run'] } });
    expect((await feed()).some((i) => i.id === 'x-2104737933614055867')).toBe(false);
    // The review was admitted (charged) before the call failed; nothing else changed.
    expect((await tool('news_context', {})).value.budget).toEqual({ ...before, reviews: before.reviews - 1 });
  });

  it('refuses reviewed wording that breaks the publish rules', async () => {
    const bad = await tool('news_publish', { ...draft, title: { en: 'REVIEW-LINK merch' } });
    expect(bad).toMatchObject({ isError: true, value: { errors: ['wording review returned unusable text; retry next run'] } });
    expect((await feed()).some((i) => i.id === 'x-2104737933614055867')).toBe(false);
  });

  it("refuses a review that altered a member's name, writing nothing", async () => {
    const before = (await tool('news_context', {})).value.budget;
    const renamed = await tool('news_publish', { ...beni, members: ['八雲べに'], ends_at: null, title: { ja: '八雲べに グッズ', en: 'REVIEW-NAME merch' }, sources: [post('2104737933614055867')] });
    expect(renamed).toMatchObject({ isError: true, value: { errors: ['wording review returned unusable text; retry next run'] } });
    expect((await tool('news_context', {})).value.budget).toEqual({ ...before, reviews: before.reviews - 1 });
  });

  it('publishes the reviewed wording', async () => {
    await reviewCalls();
    expect((await tool('news_publish', draft)).value.action).toBe('created');
    const item = (await feed()).find((i) => i.id === 'x-2104737933614055867');
    expect(item).toMatchObject({ title: filled(beni.title), summary: filled(beni.summary) });
    expect(await reviewCalls()).toHaveLength(1);
  });
});

describe("post media from X (owner, 2026-10-09: every post shows a picture)", () => {
  const plain = { kind: 'merch', importance: 1, title: { ja: 'お知らせ', en: 'Notice' }, summary: { en: 'Details in the post.' } };
  const imageOf = async (id) => (await feed()).find((i) => i.id === `x-${id}`)?.imageUrl;

  it("stores the post's first attachment when the caller sends no image", async () => {
    await mediaCalls();
    const { value } = await tool('news_publish', { ...plain, sources: [post('2106323387337388167')] });
    expect(value).toEqual({ action: 'created', id: 'x-2106323387337388167', warnings: [] });
    expect(await imageOf('2106323387337388167')).toBe(VIDEO_STILL);
    expect(await mediaCalls()).toEqual(['2106323387337388167']);
  });

  it("takes a quoted post's photo, and reads X only for new posts", async () => {
    expect((await tool('news_publish', { ...plain, sources: [post('2107765497110638745')] })).value.action).toBe('created');
    expect(await imageOf('2107765497110638745')).toBe(QUOTED_PHOTO);
    // An identical re-publish cites no new post: X is not asked again.
    await mediaCalls();
    expect((await tool('news_publish', { ...plain, sources: [post('2107765497110638745')] })).value.action).toBe('unchanged');
    expect(await mediaCalls()).toEqual([]);
  });

  it("gives a text-only post its author's picture, and a later post's media replaces it", async () => {
    expect((await tool('news_publish', { ...plain, sources: [post('2107900000000000005')] })).value.action).toBe('created');
    expect(await imageOf('2107900000000000005')).toBe(GALLERIA_AVATAR);
    const follow = await tool('news_publish', { ...plain, sources: [post('2107900000000000005'), post('2105000000000000003')] });
    expect(follow.value.action).toBe('updated');
    expect(await imageOf('2107900000000000005')).toBe(LATER_PHOTO);
  });

  it("keeps the caller's image without asking X", async () => {
    await mediaCalls();
    const sent = { ...plain, title: { en: 'Notice two' }, image_url: beni.image_url, sources: [post('2107000000000000009')] };
    expect((await tool('news_publish', sent)).value.action).toBe('created');
    expect(await imageOf('2107000000000000009')).toBe(beni.image_url);
    expect(await mediaCalls()).toEqual([]);
  });

  it('publishes without a picture when X cannot answer, and news_retry_image reads it later', async () => {
    const down = await tool('news_publish', { ...plain, title: { en: 'Notice three' }, sources: [post(X_DOWN)] });
    expect(down.value).toEqual({ action: 'created', id: `x-${X_DOWN}`, warnings: [
      "image: X could not show the post's media now; news_retry_image reads it again",
    ] });
    expect(await imageOf(X_DOWN)).toBeNull();
    // A failed read waits an hour before news_context offers it again (review round 1: backoff).
    expect((await tool('news_context', {})).value.image_retry).not.toContain(`x-${X_DOWN}`);
    await mf.dispatchFetch(`${ORIGIN}/fixture/clock`, { method: 'POST', body: '2026-10-08T14:00:00Z' });
    expect((await tool('news_context', {})).value.image_retry).toContain(`x-${X_DOWN}`);
    await mf.dispatchFetch(`${ORIGIN}/fixture/media-up`);
    await mediaCalls();
    expect((await tool('news_retry_image', { id: `x-${X_DOWN}` })).value).toEqual({ action: 'updated', id: `x-${X_DOWN}`, warnings: [] });
    expect(await imageOf(X_DOWN)).toBe(LATER_PHOTO);
    expect(await mediaCalls()).toEqual([X_DOWN]);
    // Done: no longer listed, and another retry asks nothing.
    expect((await tool('news_context', {})).value.image_retry).not.toContain(`x-${X_DOWN}`);
    expect((await tool('news_retry_image', { id: `x-${X_DOWN}` })).value.action).toBe('unchanged');
    expect(await mediaCalls()).toEqual([]);
    await mf.dispatchFetch(`${ORIGIN}/fixture/clock`, { method: 'POST', body: '2026-10-08T13:00:00Z' });
  });
});

describe('related pictures (image_from): a post with no picture of its own', () => {
  const plain = { kind: 'merch', importance: 1, title: { ja: 'お知らせ', en: 'Notice' }, summary: { en: 'Details in the post.' } };
  const imageOf = async (id) => (await feed()).find((i) => i.id === `x-${id}`)?.imageUrl;
  const from = (id, handle) => `https://x.com/${handle}/status/${id}`;

  it("uses the photo of an earlier post by the source's own account", async () => {
    await mediaCalls();
    const { value } = await tool('news_publish', { ...plain, sources: [post('2107900000000000017')], image_from: from('2100000000000000013', 'GALLERIA_GM') });
    expect(value).toEqual({ action: 'created', id: 'x-2107900000000000017', warnings: [] });
    expect(await imageOf('2107900000000000017')).toBe(GALLERIA_PC);
    expect(await mediaCalls()).toEqual(['2107900000000000017', '2100000000000000013']);
  });

  it('takes a named picture only when that post shows it, and an official post is trusted', async () => {
    const wrong = await tool('news_publish', {
      ...plain, sources: [post('2107900000000000019')], image_from: from('2100000000000000007', 'Vspo77'), image_url: 'https://pbs.twimg.com/media/NOT-THERE.jpg',
    });
    expect(wrong.value).toEqual({ action: 'created', id: 'x-2107900000000000019', warnings: ['image_from: that post does not show image_url; not used'] });
    expect(await imageOf('2107900000000000019')).toBe(GALLERIA_AVATAR);
    const right = await tool('news_publish', {
      ...plain, sources: [post('2107900000000000019')], image_from: from('2100000000000000007', 'Vspo77'), image_url: OFFICIAL_PHOTO,
    });
    expect(right.value).toEqual({ action: 'updated', id: 'x-2107900000000000019', warnings: [] });
    expect(await imageOf('2107900000000000019')).toBe(OFFICIAL_PHOTO);
  });

  it('refuses a picture from an account that is neither the source, VSPO nor a member', async () => {
    const fan = await tool('news_publish', { ...plain, sources: [post('2107900000000000021')], image_from: from('2100000000000000011', 'Vspo77') });
    expect(fan.value).toEqual({ action: 'created', id: 'x-2107900000000000021', warnings: [
      "image_from: @random_fan is not this item's source account, VSPO or a member; not used",
    ] });
    expect(await imageOf('2107900000000000021')).toBe(GALLERIA_AVATAR);
  });

  it("keeps the post's own media and does not ask X about the related post", async () => {
    await mediaCalls();
    const mine = await tool('news_publish', { ...plain, sources: [post('2107000000000000023')], image_from: from('2100000000000000007', 'Vspo77') });
    expect(mine.value).toEqual({ action: 'created', id: 'x-2107000000000000023', warnings: [] });
    expect(await imageOf('2107000000000000023')).toBe(OWN_PHOTO);
    expect(await mediaCalls()).toEqual(['2107000000000000023']);
  });
});

describe('picture state across operations (GPT-6 Pro review, round 1)', () => {
  const plain = { kind: 'merch', importance: 1, title: { ja: 'お知らせ', en: 'Notice' }, summary: { en: 'Details in the post.' } };
  const imageOf = async (id) => (await feed()).find((i) => i.id === `x-${id}`)?.imageUrl;
  const retryList = async () => (await tool('news_context', { limit: 40 })).value.image_retry;
  const setMedia = (answers) => mf.dispatchFetch(`${ORIGIN}/fixture/media-set`, { method: 'POST', body: JSON.stringify(answers) });
  const at = (iso) => mf.dispatchFetch(`${ORIGIN}/fixture/clock`, { method: 'POST', body: iso });

  it('keeps an explicit clear: not offered for retry, not restored, until a new post brings a picture', async () => {
    expect((await tool('news_publish', { ...plain, sources: [post('2107900000000000031')] })).value.action).toBe('created');
    expect(await imageOf('2107900000000000031')).toBe(GALLERIA_AVATAR);
    expect((await tool('news_publish', { ...plain, sources: [post('2107900000000000031')], clear: ['image_url'] })).value.action).toBe('updated');
    expect(await imageOf('2107900000000000031')).toBeNull();
    expect(await retryList()).not.toContain('x-2107900000000000031');
    await mediaCalls();
    expect((await tool('news_retry_image', { id: 'x-2107900000000000031' })).value.action).toBe('unchanged');
    expect(await mediaCalls()).toEqual([]);
    expect(await imageOf('2107900000000000031')).toBeNull();
    // A later post may set a picture again (posts the clear covered never do; review round 2).
    expect((await tool('news_publish', { ...plain, sources: [post('2107900000000000031'), post('2108000000000000081')] })).value.action).toBe('updated');
    expect(await imageOf('2107900000000000031')).toBe('https://pbs.twimg.com/media/PHOTO-41.jpg');
  });

  it("applies the photo a conflicting first attempt already read, without asking X again", async () => {
    expect((await tool('news_publish', { ...plain, sources: [post('2107900000000000039')] })).value.action).toBe('created');
    expect(await imageOf('2107900000000000039')).toBe(GALLERIA_AVATAR);
    await mf.dispatchFetch(`${ORIGIN}/fixture/compete`, { method: 'POST', body: JSON.stringify({ id: '2105000000000000043', item: 'x-2107900000000000039' }) });
    await mediaCalls();
    const raced = await tool('news_publish', { ...plain, sources: [post('2107900000000000039'), post('2105000000000000043')] });
    expect(raced.value.action).toBe('updated');
    expect(await imageOf('2107900000000000039')).toBe('https://pbs.twimg.com/media/PHOTO-43.jpg');
    expect(await mediaCalls()).toEqual(['2105000000000000043']);
  });

  it("lets a later post's own photo replace a related picture", async () => {
    const related = await tool('news_publish', { ...plain, sources: [post('2107900000000000045')], image_from: 'https://x.com/Vspo77/status/2100000000000000007' });
    expect(related.value.warnings).toEqual([]);
    expect(await imageOf('2107900000000000045')).toBe(OFFICIAL_PHOTO);
    expect((await tool('news_publish', { ...plain, sources: [post('2107900000000000045'), post('2105000000000000047')] })).value.action).toBe('updated');
    expect(await imageOf('2107900000000000045')).toBe('https://pbs.twimg.com/media/PHOTO-47.jpg');
  });

  it("matches the same attachment in X's other URL form, and stores X's own URL", async () => {
    const modern = await tool('news_publish', {
      ...plain, sources: [post('2107900000000000049')], image_from: 'https://x.com/Vspo77/status/2100000000000000007',
      image_url: 'https://pbs.twimg.com/media/OFFICIAL-PHOTO?format=jpg&name=large',
    });
    expect(modern.value).toEqual({ action: 'created', id: 'x-2107900000000000049', warnings: [] });
    expect(await imageOf('2107900000000000049')).toBe(OFFICIAL_PHOTO);
  });

  it("trusts every account the item already cites, not only this request's", async () => {
    expect((await tool('news_publish', { ...plain, sources: [post('2107900000000000051'), post('2106000000000000053')] })).value.action).toBe('created');
    const partial = await tool('news_publish', { ...plain, sources: [post('2106000000000000053')], image_from: 'https://x.com/GALLERIA_GM/status/2100000000000000013' });
    // The item is named after its oldest post (053).
    expect(partial.value).toEqual({ action: 'updated', id: 'x-2106000000000000053', warnings: [] });
    expect(await imageOf('2106000000000000053')).toBe(GALLERIA_PC);
  });

  it('retires an item X answers empty for, backs off failures, and offers the least recently tried first', async () => {
    await setMedia({ '2107900000000000033': { image: null, avatar: null, author: 'GALLERIA_GM', media: [] }, '2107900000000000035': 'fail', '2107900000000000037': 'fail' });
    await at('2026-10-08T13:00:00Z');
    for (const id of ['2107900000000000033', '2107900000000000035', '2107900000000000037']) {
      expect((await tool('news_publish', { ...plain, title: { en: `Notice ${id}` }, sources: [post(id)] })).value.action).toBe('created');
    }
    const mine = (list) => list.filter((id) => ['x-2107900000000000033', 'x-2107900000000000035', 'x-2107900000000000037'].includes(id));
    // X answered for 033: nothing to retry. 035 and 037 failed just now: they wait an hour.
    expect(mine(await retryList())).toEqual([]);
    await at('2026-10-08T14:00:00Z');
    const first = mine(await retryList());
    expect(first.sort()).toEqual(['x-2107900000000000035', 'x-2107900000000000037']);
    // Retry one; it fails again and waits 2 h, so the other comes first an hour later.
    const tried = first[0];
    const other = first[1];
    expect((await tool('news_retry_image', { id: tried })).value.action).toBe('unchanged');
    await at('2026-10-08T15:00:00Z');
    expect(mine(await retryList())[0]).toBe(other);
    // Asked early, the endpoint enforces the wait itself and asks X nothing.
    await mediaCalls();
    expect((await tool('news_retry_image', { id: tried })).value.action).toBe('unchanged');
    expect(await mediaCalls()).toEqual([]);
    // The other recovers once X answers.
    await setMedia({ [other.slice(2)]: { image: 'https://pbs.twimg.com/media/BACK.jpg', avatar: GALLERIA_AVATAR, author: 'GALLERIA_GM', media: ['https://pbs.twimg.com/media/BACK.jpg'] } });
    expect((await tool('news_retry_image', { id: other })).value.action).toBe('updated');
    expect(await imageOf(other.slice(2))).toBe('https://pbs.twimg.com/media/BACK.jpg');
  });
});

describe('picture state, per-source evidence (GPT-6 Pro review, round 2)', () => {
  const plain = { kind: 'merch', importance: 1, title: { ja: 'お知らせ', en: 'Notice' }, summary: { en: 'Details in the post.' } };
  const imageOf = async (id) => (await feed()).find((i) => i.id === `x-${id}`)?.imageUrl;
  const retryList = async () => (await tool('news_context', { limit: 40 })).value.image_retry;
  const setMedia = (answers) => mf.dispatchFetch(`${ORIGIN}/fixture/media-set`, { method: 'POST', body: JSON.stringify(answers) });
  const at = (iso) => mf.dispatchFetch(`${ORIGIN}/fixture/clock`, { method: 'POST', body: iso });
  const sql = (q, ...binds) => mf.dispatchFetch(`${ORIGIN}/fixture/sql`, { method: 'POST', body: JSON.stringify({ sql: q, binds }) });
  const photo = (n) => `https://pbs.twimg.com/media/PHOTO-${n}.jpg`;
  const answer = (image, author = 'Vspo77') => ({ image, avatar: null, author, media: image ? [image] : [] });

  it('keeps a competing clear: a cached answer for a post the clear covered is not applied', async () => {
    await at('2026-10-08T16:00:00Z');
    expect((await tool('news_publish', { ...plain, sources: [post('2107900000000000059')] })).value.action).toBe('created');
    await mf.dispatchFetch(`${ORIGIN}/fixture/compete`, { method: 'POST', body: JSON.stringify({ id: '2105000000000000055', item: 'x-2107900000000000059', clear: true }) });
    await mediaCalls();
    const raced = await tool('news_publish', { ...plain, sources: [post('2107900000000000059'), post('2105000000000000055')] });
    expect(raced.value.action).toBe('unchanged');
    expect(await imageOf('2107900000000000059')).toBeNull();
    expect(await mediaCalls()).toEqual(['2105000000000000055']);
  });

  it("keeps a new post's failed read retryable after X answered the older posts empty", async () => {
    await at('2026-10-08T16:00:00Z');
    await setMedia({ '2107900000000000063': answer(null, 'GALLERIA_GM'), '2108000000000000067': 'fail' });
    expect((await tool('news_publish', { ...plain, title: { en: 'Notice 063' }, sources: [post('2107900000000000063')] })).value.action).toBe('created');
    expect(await retryList()).not.toContain('x-2107900000000000063');
    const failed = await tool('news_publish', { ...plain, title: { en: 'Notice 063' }, sources: [post('2107900000000000063'), post('2108000000000000067')] });
    expect(failed.value.warnings).toContain("image: X could not show the post's media now; news_retry_image reads it again");
    await at('2026-10-08T17:00:00Z');
    expect(await retryList()).toContain('x-2107900000000000063');
    await setMedia({ '2108000000000000067': answer(photo(67)) });
    expect((await tool('news_retry_image', { id: 'x-2107900000000000063' })).value.action).toBe('updated');
    expect(await imageOf('2107900000000000063')).toBe(photo(67));
  });

  it("after a clear, a new post's failed read is retried from that post only, never the cleared ones", async () => {
    await at('2026-10-08T16:00:00Z');
    expect((await tool('news_publish', { ...plain, title: { en: 'Notice 065' }, sources: [post('2107900000000000065')] })).value.action).toBe('created');
    expect(await imageOf('2107900000000000065')).toBe('https://pbs.twimg.com/media/OWN-65.jpg');
    expect((await tool('news_publish', { ...plain, title: { en: 'Notice 065' }, sources: [post('2107900000000000065')], clear: ['image_url'] })).value.action).toBe('updated');
    await setMedia({ '2108000000000000069': 'fail' });
    const failed = await tool('news_publish', { ...plain, title: { en: 'Notice 065' }, sources: [post('2107900000000000065'), post('2108000000000000069')] });
    expect(failed.value.warnings).toContain("image: X could not show the post's media now; news_retry_image reads it again");
    await at('2026-10-08T17:00:00Z');
    expect(await retryList()).toContain('x-2107900000000000065');
    await setMedia({ '2108000000000000069': answer(photo(69)) });
    await mediaCalls();
    expect((await tool('news_retry_image', { id: 'x-2107900000000000065' })).value.action).toBe('updated');
    expect(await imageOf('2107900000000000065')).toBe(photo(69));
    expect(await mediaCalls()).toEqual(['2108000000000000069']);
  });

  it("does not settle an older unresolved post when a new post answers empty", async () => {
    await at('2026-10-08T16:00:00Z');
    await setMedia({ '2107900000000000073': 'fail', '2108000000000000075': answer(null) });
    expect((await tool('news_publish', { ...plain, title: { en: 'Notice 073' }, sources: [post('2107900000000000073')] })).value.action).toBe('created');
    expect((await tool('news_publish', { ...plain, title: { en: 'Notice 073' }, sources: [post('2107900000000000073'), post('2108000000000000075')] })).value.action).toBe('updated');
    await at('2026-10-08T17:00:00Z');
    expect(await retryList()).toContain('x-2107900000000000073');
    await setMedia({ '2107900000000000073': answer(photo(73), 'GALLERIA_GM') });
    expect((await tool('news_retry_image', { id: 'x-2107900000000000073' })).value.action).toBe('updated');
    expect(await imageOf('2107900000000000073')).toBe(photo(73));
  });

  it("records an older row's origin without reading its store page inside the wait", async () => {
    await at('2026-10-08T18:00:00Z');
    const link = 'https://store.vspo.jp/en/products/down';
    const down = { ...beni, members: [], ends_at: null, sources: [post('2107757840760738134')], link_url: link, summary: { en: 'Orders close tonight.' } };
    // As if written before migration 0004, with the store page's read failing five minutes ago.
    await sql('UPDATE news_item SET image_origin = NULL, revision = revision + 1 WHERE id = ?1', 'x-2107757840760738134');
    await sql('UPDATE news_link_check SET checked_at = ?2, failures = 1 WHERE link_url = ?1', link, '2026-10-08T17:55:00Z');
    const before = (await tool('news_context', {})).value.budget;
    await linkCalls();
    const again = await tool('news_publish', down);
    expect(again.value.action).toBe('updated');
    expect(await linkCalls()).toEqual([]);
    expect((await tool('news_context', {})).value.budget).toEqual(before);
    // Once recorded, the same publish is unchanged.
    expect((await tool('news_publish', down)).value.action).toBe('unchanged');
  });
});

describe('picture retries read the posts still unresolved (GPT-6 Pro review, round 3)', () => {
  const plain = { kind: 'merch', importance: 1, title: { ja: 'お知らせ', en: 'Notice 083' }, summary: { en: 'Details in the post.' } };
  const imageOf = async (id) => (await feed()).find((i) => i.id === `x-${id}`)?.imageUrl;
  const retryList = async () => (await tool('news_context', { limit: 40 })).value.image_retry;
  const setMedia = (answers) => mf.dispatchFetch(`${ORIGIN}/fixture/media-set`, { method: 'POST', body: JSON.stringify(answers) });
  const at = (iso) => mf.dispatchFetch(`${ORIGIN}/fixture/clock`, { method: 'POST', body: iso });
  const empty = { image: null, avatar: null, author: 'GALLERIA_GM', media: [] };
  const older = ['2107900000000000083', '2107900000000000085', '2107900000000000087', '2107900000000000089'];

  it('a fifth post whose read failed is retried itself, not settled by four older empty answers', async () => {
    await at('2026-10-08T16:00:00Z');
    await setMedia(Object.fromEntries([...older.map((id) => [id, empty]), ['2108000000000000091', 'fail']]));
    expect((await tool('news_publish', { ...plain, sources: older.map(post) })).value.action).toBe('created');
    expect(await retryList()).not.toContain('x-2107900000000000083');
    const added = await tool('news_publish', { ...plain, sources: [post(older[0]), post('2108000000000000091')] });
    expect(added.value.warnings).toContain("image: X could not show the post's media now; news_retry_image reads it again");
    await at('2026-10-08T17:00:00Z');
    expect(await retryList()).toContain('x-2107900000000000083');
    await setMedia({ '2108000000000000091': { image: 'https://pbs.twimg.com/media/PHOTO-91.jpg', avatar: null, author: 'Vspo77', media: ['https://pbs.twimg.com/media/PHOTO-91.jpg'] } });
    await mediaCalls();
    expect((await tool('news_retry_image', { id: 'x-2107900000000000083' })).value.action).toBe('updated');
    expect(await imageOf('2107900000000000083')).toBe('https://pbs.twimg.com/media/PHOTO-91.jpg');
    // Only the unresolved post was asked, within the four-read bound.
    expect(await mediaCalls()).toEqual(['2108000000000000091']);
  });

  it('a retry reads at most four unresolved posts, and the next one carries on from the rest', async () => {
    const six = ['2107950000000000093', '2107950000000000095', '2107950000000000097', '2107950000000000099', '2107950000000000101', '2107950000000000103'];
    const photo = 'https://pbs.twimg.com/media/PHOTO-103.jpg';
    await at('2026-10-08T16:00:00Z');
    await setMedia(Object.fromEntries(six.map((id) => [id, 'fail'])));
    await mediaCalls();
    // At most four posts a publish: the item gathers six over two, every read failing.
    const notice = { ...plain, title: { ja: 'お知らせ', en: 'Notice 093' } };
    expect((await tool('news_publish', { ...notice, sources: six.slice(0, 4).map(post) })).value.action).toBe('created');
    expect((await tool('news_publish', { ...notice, sources: [six[0], ...six.slice(4)].map(post) })).value.action).toBe('updated');
    expect(await mediaCalls()).toEqual(six);
    // Two failed reads in a row: the next waits two hours.
    await at('2026-10-08T18:00:00Z');
    await setMedia({ ...Object.fromEntries(six.map((id) => [id, empty])), '2107950000000000103': { ...empty, image: photo, media: [photo] } });
    expect((await tool('news_retry_image', { id: 'x-2107950000000000093' })).value.action).toBe('unchanged');
    expect(await mediaCalls()).toEqual(six.slice(0, 4));
    // Progress, not a failure: listed again at once, and the next retry reads only the rest.
    expect(await retryList()).toContain('x-2107950000000000093');
    expect((await tool('news_retry_image', { id: 'x-2107950000000000093' })).value.action).toBe('updated');
    expect(await mediaCalls()).toEqual(six.slice(4));
    expect(await imageOf('2107950000000000093')).toBe(photo);
  });
});

describe('a rejected image_from read leaves its post unresolved (GPT-6 Pro review, round 4)', () => {
  const notice = { kind: 'merch', importance: 1, title: { ja: 'お知らせ', en: 'Notice 105' }, summary: { en: 'Details in the post.' } };
  const imageOf = async (id) => (await feed()).find((i) => i.id === `x-${id}`)?.imageUrl;
  const retryList = async () => (await tool('news_context', { limit: 40 })).value.image_retry;
  const setMedia = (answers) => mf.dispatchFetch(`${ORIGIN}/fixture/media-set`, { method: 'POST', body: JSON.stringify(answers) });
  const at = (iso) => mf.dispatchFetch(`${ORIGIN}/fixture/clock`, { method: 'POST', body: iso });
  const empty = { image: null, avatar: null, author: 'GALLERIA_GM', media: [] };

  // A answered empty; B's read failed, so B is still to be read. A writing update then names B in image_from,
  // and that related read is refused; B's own picture must still be found by the retry.
  const refusedThenRetried = async ({ a, b, answer, imageUrl, warning, want }) => {
    await at('2026-10-08T16:00:00Z');
    await setMedia({ [a]: empty, [b]: 'fail' });
    expect((await tool('news_publish', { ...notice, sources: [post(a)] })).value.action).toBe('created');
    expect((await tool('news_publish', { ...notice, sources: [post(a), post(b)] })).value.action).toBe('updated');
    await at('2026-10-08T16:10:00Z');
    await setMedia({ [b]: answer });
    const update = await tool('news_publish', {
      ...notice, importance: 2, sources: [post(b)], image_from: post(b), ...(imageUrl ? { image_url: imageUrl } : {}),
    });
    expect(update.value).toMatchObject({ action: 'updated', warnings: [warning] });
    expect(await imageOf(a)).toBeNull();
    await at('2026-10-08T17:00:00Z');
    expect(await retryList()).toContain(`x-${a}`);
    await mediaCalls();
    expect((await tool('news_retry_image', { id: `x-${a}` })).value.action).toBe('updated');
    expect(await mediaCalls()).toEqual([b]);
    expect(await imageOf(a)).toBe(want);
  };

  it('a post whose only photo is its quoted post\'s', async () => {
    const quoted = 'https://pbs.twimg.com/media/QUOTED-107.jpg';
    await refusedThenRetried({
      a: '2107960000000000105', b: '2107960000000000107', answer: { ...empty, image: quoted },
      warning: 'image_from: that post has no picture; not used', want: quoted,
    });
  });

  it('a post with its own photo, named with a different attachment', async () => {
    const own = 'https://pbs.twimg.com/media/OWN-111.jpg';
    await refusedThenRetried({
      a: '2107970000000000109', b: '2107970000000000111', answer: { ...empty, image: own, media: [own] },
      imageUrl: 'https://pbs.twimg.com/media/SOMETHING-ELSE.jpg', warning: 'image_from: that post does not show image_url; not used', want: own,
    });
  });
});
