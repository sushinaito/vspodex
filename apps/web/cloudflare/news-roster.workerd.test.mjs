// @vitest-environment node
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newsMigrations } from './news-migrations.testlib.mjs';
import { tournamentRosterSchemaStatements } from '../../../scripts/d1-migration/tournament-roster-schema.mjs';
import { reviewRecheckSchemaStatements } from '../../../scripts/d1-migration/review-recheck-schema.mjs';

/**
 * news_roster (2026-11-22): the Grok news routine saves a tournament team it read on X into APP_DB's
 * app_tournament_roster, the table the instant reviewer's lookup_roster reads, and asks the reviewer to look
 * again at the team's VSPO members who are live now.
 *
 * Why: ぶいすぽGG APEX vol.2's 20 teams were posted only as an image on X (2026-11-19). Grok read the post, but
 * news items keep only VSPO slugs, and the daily reviewer (the only roster writer) cannot read X, so three live
 * POVs of the 11/22 scrim had no teammates.
 *
 * Failure modes and expected outcomes:
 * - a team with no VSPO roster member, or a malformed team: refused, nothing written (the table is the
 *   reviewer's evidence, and it holds at most 500 teams);
 * - a source that is not an X post, too old, in the future, or that X says does not exist: refused; X unable to
 *   answer: refused with "retry next run" (never saved unverified);
 * - a post by anyone but @Vspo77, @VSPO_EN or a VSPO member's own account (oEmbed's real author, not the URL's
 *   handle): refused. A saved roster is strong evidence for the reviewer, so a stranger's or a troll's post must
 *   never become one, even if the routine is misled; a member's own post about her team is enough for that team;
 * - a member's quote of the organiser's list: the quoted list's picture is kept as the source image;
 * - the post's own images: kept as sources beside the post, so a reviewer without X can open the team list;
 *   when X cannot show them, the team is still saved from the verified post, with a warning;
 * - a re-save of the same team: "unchanged", and no new review is asked for;
 * - a changed or new team: rechecks only for live, visible streams of the team's VSPO members, at most three,
 *   and not again for a stream asked about within 30 minutes (each recheck is a paid review);
 * - a full table, a missing APP_DB, or an unavailable roster: refused, nothing written.
 */

const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire('miniflare');
const { build } = wranglerRequire('esbuild');

const TOKEN = 'r'.repeat(48);
const ORIGIN = 'https://staging.vspodex.app';
const NOW = '2026-11-22T12:00:00Z';
const TWITTER_EPOCH = 1288834974657n;
const idAt = (iso, seq = 1) => String(((BigInt(Date.parse(iso)) - TWITTER_EPOCH) << 22n) + BigInt(seq));
// The organiser's real team-list post (2026-11-19) and its two images; an older post; one X cannot confirm now.
const LIST = '2123258711292752031';
const OLD = idAt('2026-10-01T00:00:00Z');
const FUTURE = idAt('2026-11-23T00:00:00Z');
const GONE = idAt('2026-11-20T00:00:00Z', 2);
const X_DOWN = idAt('2026-11-20T00:00:00Z', 3);
const NO_MEDIA = idAt('2026-11-20T00:00:00Z', 4);
const OUTSIDER = idAt('2026-11-20T00:00:00Z', 5);
const QUOTE = idAt('2026-11-20T00:00:00Z', 6);
const AUTHORS = { [LIST]: 'n0ah_kurumi', [OLD]: 'n0ah_kurumi', [FUTURE]: 'n0ah_kurumi', [NO_MEDIA]: 'Lisa_hanabusa', [OUTSIDER]: 'some_organiser', [QUOTE]: 'xprprQPI' };
const IMAGES = ['https://pbs.twimg.com/media/HXdUgmwbQAARAjV.jpg', 'https://pbs.twimg.com/media/HXdUiIjacAAnc_t.jpg'];
const ROSTER = [
  { slug: 'hanabusa-lisa', names: ['英リサ', 'Hanabusa Lisa'], ja: '英リサ', xHandles: ['Lisa_hanabusa'] },
  { slug: 'kaminari-qpi', names: ['神成きゅぴ', 'Kaminari Qpi'], ja: '神成きゅぴ', xHandles: ['xprprQPI'] },
  { slug: 'kurumi-noah', names: ['胡桃のあ', 'Kurumi Noah'], ja: '胡桃のあ', xHandles: ['n0ah_kurumi'] },
  { slug: 'aizawa-ema', names: ['藍沢エマ', 'Aizawa Ema'], ja: '藍沢エマ', xHandles: ['Ema_Aizawa'] },
  { slug: 'saotome-berry', names: ['早乙女ベリー'], ja: '早乙女ベリー', xHandles: ['berry_x'] },
  { slug: 'komori-met', names: ['小森めと'], ja: '小森めと', xHandles: ['Met_Komori'] },
];
const uuid = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const CHANNELS = { 'hanabusa-lisa': uuid(1), 'kaminari-qpi': uuid(2), 'kurumi-noah': uuid(3), 'aizawa-ema': uuid(4), 'saotome-berry': uuid(5), 'komori-met': uuid(6) };
const team5 = {
  tag: 'vspogg-apex-2', team: 'チーム5', aliases: ['ぶいすぽGG', 'ぶいすぽGG チーム5'],
  members: [{ name: '英リサ' }, { name: 'トナカイト' }, { name: '赤見かるび' }],
  source: `https://x.com/n0ah_kurumi/status/${LIST}`,
};

let mf;
let app;
let rpcId = 0;
const rpc = async (method, params, path = '/api/news/mcp') => (await mf.dispatchFetch(`${ORIGIN}${path}`, {
  method: 'POST',
  body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
})).json();
const roster = async (args, path) => {
  const reply = await rpc('tools/call', { name: 'news_roster', arguments: args }, path);
  return { isError: reply.result?.isError === true, value: JSON.parse(reply.result.content[0].text) };
};
const saved = async () => (await app.prepare('SELECT tag, team, tier, aliases, members, sources FROM app_tournament_roster ORDER BY team').all()).results
  .map((r) => ({ ...r, aliases: JSON.parse(r.aliases), members: JSON.parse(r.members), sources: JSON.parse(r.sources) }));
const rechecks = async () => (await app.prepare('SELECT stream_id, requested_at, reason FROM app_review_recheck ORDER BY stream_id').all()).results;

beforeAll(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      contents: `import { handleNewsMcp } from './news-mcp.ts';
        const AUTHORS = ${JSON.stringify(AUTHORS)};
        const IMAGES = ${JSON.stringify(IMAGES)};
        const ROSTER = ${JSON.stringify(ROSTER)};
        let calls = { author: 0, media: 0 };
        const deps = {
          now: () => new Date('${NOW}'),
          postAuthor: async (handle, id) => { calls.author++; if (id === '${X_DOWN}') throw new Error('oembed down'); return AUTHORS[id] ?? null; },
          postMedia: async (id) => {
            calls.media++;
            if (id === '${NO_MEDIA}') throw new Error('syndication down');
            if (id === '${QUOTE}') return { image: IMAGES[1], avatar: null, author: 'xprprQPI', media: [] };
            return id === '${LIST}' ? { image: IMAGES[0], avatar: null, author: 'n0ah_kurumi', media: IMAGES } : null;
          },
          roster: async () => ROSTER,
        };
        export default { async fetch(request, env) {
          const path = new URL(request.url).pathname;
          if (path === '/fixture/calls') { const c = calls; calls = { author: 0, media: 0 }; return Response.json(c); }
          if (path === '/fixture/no-app-db') return handleNewsMcp(request, { ...env, APP_DB: undefined }, deps);
          // A roster write whose batch fails (D1 reset, overload): nothing is known to be saved.
          if (path === '/fixture/failing-write') return handleNewsMcp(request, { ...env, APP_DB: { prepare: (sql) => env.APP_DB.prepare(sql), batch: async () => { throw new Error('D1_ERROR: storage reset'); } } }, deps);
          if (path === '/fixture/no-roster') return handleNewsMcp(request, env, { ...deps, roster: async () => { throw new Error('d1 down'); } });
          return handleNewsMcp(request, env, deps);
        }};`,
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
  });
  mf = new Miniflare({ ...convertV4MiniflareOptions({
    cf: false,
    workers: [{ name: 'news-roster-test', modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-09-01',
      d1Databases: { NEWS_DB: 'news-roster-news', APP_DB: 'news-roster-app' }, bindings: { NEWS_MCP_TOKEN: TOKEN } }],
  }), telemetry: { enabled: false } });
  const news = await mf.getD1Database('NEWS_DB');
  for (const statement of newsMigrations()) await news.exec(statement);
  app = await mf.getD1Database('APP_DB');
  for (const s of [...tournamentRosterSchemaStatements, ...reviewRecheckSchemaStatements]) await app.prepare(s.sql).run();
  // The two APP_DB tables the recheck reads, with the production index names it names (the real schema and its
  // row reads are checked in scripts/d1-migration/news-roster-store-runtime.test.mjs).
  for (const sql of [
    'CREATE TABLE public__channel(id TEXT PRIMARY KEY, slug TEXT NOT NULL, display_name TEXT NOT NULL, is_active INTEGER NOT NULL, review_status TEXT NOT NULL)',
    'CREATE INDEX public__channel_slug_idx ON public__channel(slug)',
    'CREATE TABLE public__stream(id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, status TEXT NOT NULL, is_hidden INTEGER NOT NULL, title TEXT NOT NULL)',
    'CREATE INDEX public__stream_channel_status_idx ON public__stream(channel_id, status)',
  ]) await app.prepare(sql).run();
  await app.batch(Object.entries(CHANNELS).map(([slug, id]) =>
    app.prepare("INSERT INTO public__channel VALUES (?1, ?2, ?2, ?3, 'approved')").bind(id, slug, slug === 'komori-met' ? 0 : 1)));
}, 60_000);
afterAll(async () => { await mf?.dispose(); });

beforeEach(async () => {
  await app.batch([
    app.prepare('DELETE FROM app_tournament_roster'),
    app.prepare('DELETE FROM app_review_recheck'),
    app.prepare('DELETE FROM public__stream'),
  ]);
  const stream = app.prepare('INSERT INTO public__stream VALUES (?1, ?2, ?3, ?4, ?5)');
  await app.batch([
    // Lisa is live in the scrim; her ended stream and a hidden live duplicate are not asked about.
    stream.bind(uuid(101), CHANNELS['hanabusa-lisa'], 'live', 0, '【#ぶいすぽGG】チーム５！スクリム'),
    stream.bind(uuid(102), CHANNELS['hanabusa-lisa'], 'ended', 0, '雑談'),
    stream.bind(uuid(103), CHANNELS['hanabusa-lisa'], 'live', 1, 'hidden duplicate'),
    // Qpi is live on another team; she is asked about only when her own team is saved.
    stream.bind(uuid(201), CHANNELS['kaminari-qpi'], 'live', 0, 'ぶいすぽGGすくりむ'),
    stream.bind(uuid(301), CHANNELS['kurumi-noah'], 'live', 0, 'GG スクリム'),
    stream.bind(uuid(401), CHANNELS['aizawa-ema'], 'live', 0, 'GG スクリム'),
    stream.bind(uuid(501), CHANNELS['saotome-berry'], 'live', 0, 'GG スクリム'),
    stream.bind(uuid(502), CHANNELS['saotome-berry'], 'scheduled', 0, '本番'),
    // An inactive channel's live stream is never asked about.
    stream.bind(uuid(601), CHANNELS['komori-met'], 'live', 0, 'GG スクリム'),
  ]);
  await mf.dispatchFetch(`${ORIGIN}/fixture/calls`);
});

describe('news_roster', () => {
  it('is listed with the other tools, one team per call', async () => {
    const list = await rpc('tools/list');
    const tool = list.result.tools.find((t) => t.name === 'news_roster');
    expect(tool.inputSchema).toMatchObject({ type: 'object', required: ['tag', 'team', 'members', 'source'] });
    expect(tool.inputSchema.properties.members.maxItems).toBe(8);
  });

  it("saves a team with a VSPO member from the verified post, keeps the post's images as sources, and asks for a recheck of the member's live stream", async () => {
    const { isError, value } = await roster({ ...team5, source: `https://twitter.com/someone/status/${LIST}?s=20` });
    expect(isError).toBe(false);
    expect(value).toEqual({
      action: 'saved', tag: 'vspogg-apex-2', team: 'チーム5', tier: '', vspo_members: ['hanabusa-lisa'],
      // The real author from oEmbed replaces the URL's handle; the images follow the post.
      sources: [`https://x.com/n0ah_kurumi/status/${LIST}`, ...IMAGES], rechecks: 1,
    });
    expect(await saved()).toEqual([{
      tag: 'vspogg-apex-2', team: 'チーム5', tier: '', aliases: ['ぶいすぽGG', 'ぶいすぽGG チーム5'],
      members: [{ name: '英リサ', role: '' }, { name: 'トナカイト', role: '' }, { name: '赤見かるび', role: '' }],
      sources: [`https://x.com/n0ah_kurumi/status/${LIST}`, ...IMAGES],
    }]);
    const [request, ...others] = await rechecks();
    expect(others).toEqual([]);
    expect(request.stream_id).toBe(uuid(101));
    expect(request.requested_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}$/);
    expect(request.reason).toContain('vspogg-apex-2');
    expect(request.reason).toContain('チーム5');
    expect(await (await mf.dispatchFetch(`${ORIGIN}/fixture/calls`)).json()).toEqual({ author: 1, media: 1 });
  });

  it('matches roster names after folding (width, case, spacing) and lists every VSPO member of the team', async () => {
    const { value } = await roster({ ...team5, team: 'チーム20', members: [{ name: ' 胡桃のあ ' }, { name: 'AIZAWA  EMA' }, { name: '早乙女ベリー', role: 'IGL' }] });
    expect(value.vspo_members).toEqual(['kurumi-noah', 'aizawa-ema', 'saotome-berry']);
    expect((await saved())[0].members).toEqual([{ name: '胡桃のあ', role: '' }, { name: 'AIZAWA EMA', role: '' }, { name: '早乙女ベリー', role: 'IGL' }]);
    // Three live streams; the scheduled one is reviewed when it goes live anyway.
    expect((await rechecks()).map((r) => r.stream_id)).toEqual([uuid(301), uuid(401), uuid(501)]);
  });

  it('asks about at most three live streams for one team', async () => {
    const { value } = await roster({ ...team5, team: 'Big', members: ['英リサ', '神成きゅぴ', '胡桃のあ', '藍沢エマ', '早乙女ベリー'].map((name) => ({ name })) });
    expect(value.rechecks).toBe(3);
    expect(await rechecks()).toHaveLength(3);
  });

  it('a re-save of the same team changes nothing and asks for no review; a changed team asks again only after 30 minutes', async () => {
    await roster(team5);
    const [first] = await rechecks();
    const again = await roster(team5);
    expect(again.value).toMatchObject({ action: 'unchanged', rechecks: 0 });
    expect(await rechecks()).toEqual([first]);
    // A substitution changes the team, but the stream was asked about moments ago.
    const changed = { ...team5, members: [{ name: '英リサ' }, { name: 'トナカイト' }, { name: '代打さん' }] };
    expect((await roster(changed)).value).toMatchObject({ action: 'saved', rechecks: 0 });
    expect(await rechecks()).toEqual([first]);
    expect((await saved())[0].members.map((m) => m.name)).toContain('代打さん');
    // Half an hour later the same change is asked about again.
    await app.prepare("UPDATE app_review_recheck SET requested_at = strftime('%Y-%m-%dT%H:%M:%f', 'now', '-31 minutes')").run();
    expect((await roster({ ...team5, members: [{ name: '英リサ' }, { name: 'トナカイト' }, { name: '別の代打' }] })).value).toMatchObject({ action: 'saved', rechecks: 1 });
    const [later] = await rechecks();
    expect(later.requested_at > first.requested_at).toBe(true);
  });

  it('a stream asked about within 30 minutes does not take one of the three places; the oldest-asked streams come first (round 1)', async () => {
    const five = ['英リサ', '神成きゅぴ', '胡桃のあ', '藍沢エマ', '早乙女ベリー'].map((name) => ({ name }));
    await roster({ ...team5, team: 'Big', members: five });
    expect((await rechecks()).map((r) => r.stream_id)).toEqual([uuid(101), uuid(201), uuid(301)]);
    // A change moments later: the three just asked about are cooling down, so the other two are asked about.
    const { value } = await roster({ ...team5, team: 'Big', members: [...five, { name: '代打さん' }] });
    expect(value).toMatchObject({ action: 'saved', rechecks: 2 });
    expect((await rechecks()).map((r) => r.stream_id)).toEqual([uuid(101), uuid(201), uuid(301), uuid(401), uuid(501)]);
    // Later, with every request old: the three asked about longest ago go first.
    await app.prepare("UPDATE app_review_recheck SET requested_at = strftime('%Y-%m-%dT%H:%M:%f', 'now', '-2 hours') WHERE stream_id IN (?1, ?2)").bind(uuid(401), uuid(501)).run();
    await app.prepare("UPDATE app_review_recheck SET requested_at = strftime('%Y-%m-%dT%H:%M:%f', 'now', '-1 hours') WHERE stream_id NOT IN (?1, ?2)").bind(uuid(401), uuid(501)).run();
    const before = Object.fromEntries((await rechecks()).map((r) => [r.stream_id, r.requested_at]));
    expect((await roster({ ...team5, team: 'Big', members: five })).value.rechecks).toBe(3);
    const changed = (await rechecks()).filter((r) => r.requested_at !== before[r.stream_id]).map((r) => r.stream_id);
    expect(changed).toEqual([uuid(101), uuid(401), uuid(501)]);
  });

  it('asks to retry next run when the roster write itself fails', async () => {
    const { isError, value } = await roster(team5, '/fixture/failing-write');
    expect(isError).toBe(true);
    expect(value.errors.join(' ')).toMatch(/roster store: .*retry next run/);
    expect(await saved()).toEqual([]);
    expect(await rechecks()).toEqual([]);
  });

  it('refuses a team without a VSPO member from the roster, and writes nothing', async () => {
    const { isError, value } = await roster({ ...team5, members: [{ name: '天月' }, { name: '酒寄颯馬' }] });
    expect(isError).toBe(true);
    expect(value.errors.join(' ')).toMatch(/no VSPO member/);
    expect(await saved()).toEqual([]);
    expect(await rechecks()).toEqual([]);
  });

  it.each([
    ['tag', { tag: 'VSPO GG' }, /tag/],
    ['team', { team: 'x'.repeat(81) }, /team/],
    ['empty team', { team: '  ' }, /team/],
    ['tier', { tier: 't'.repeat(25) }, /tier/],
    ['alias count', { aliases: Array.from({ length: 9 }, (_, i) => 'a' + i) }, /aliases/],
    ['alias duplicate after folding', { aliases: ['チーム5', 'チーム５'] }, /aliases/],
    ['member duplicate after folding', { members: [{ name: '英リサ' }, { name: 'Hanabusa Lisa' }, { name: 'HANABUSA  LISA' }] }, /members/],
    ['member count', { members: Array.from({ length: 9 }, (_, i) => ({ name: i ? 'p' + i : '英リサ' })) }, /members/],
    ['member name', { members: [{ name: '英リサ' }, { name: 'n'.repeat(61) }] }, /members/],
    ['member role', { members: [{ name: '英リサ', role: 'r'.repeat(17) }] }, /members/],
    ['unknown field', { stream_id: uuid(101) }, /stream_id|unknown/],
    ['source', { source: 'https://fixupx.com/n0ah_kurumi/status/' + LIST }, /source/],
  ])('refuses a malformed %s before reading X', async (_, change, pattern) => {
    const { isError, value } = await roster({ ...team5, ...change });
    expect(isError).toBe(true);
    expect(value.errors.join(' ')).toMatch(pattern);
    expect(await saved()).toEqual([]);
    expect(await (await mf.dispatchFetch(`${ORIGIN}/fixture/calls`)).json()).toEqual({ author: 0, media: 0 });
  });

  it('refuses a post that is too old, in the future, or not on X, and asks to retry when X cannot answer', async () => {
    const at = (id, handle = 'n0ah_kurumi') => ({ ...team5, source: `https://x.com/${handle}/status/${id}` });
    expect((await roster(at(OLD))).value.errors.join(' ')).toMatch(/older than 30 days/);
    expect((await roster(at(FUTURE))).value.errors.join(' ')).toMatch(/future/);
    expect((await roster(at(GONE))).value.errors.join(' ')).toMatch(/does not exist/);
    expect((await roster(at(X_DOWN))).value.errors.join(' ')).toMatch(/retry next run/);
    expect(await saved()).toEqual([]);
  });

  it("refuses a post by anyone but VSPO or a member, even behind a member's handle in the URL, and writes nothing", async () => {
    const { isError, value } = await roster({ ...team5, source: `https://x.com/n0ah_kurumi/status/${OUTSIDER}` });
    expect(isError).toBe(true);
    expect(value.errors.join(' ')).toMatch(/VSPO member's own account/);
    expect(value.errors.join(' ')).toContain('@some_organiser');
    expect(await saved()).toEqual([]);
    expect(await rechecks()).toEqual([]);
  });

  it("keeps the quoted list's picture when a member's post quotes the organiser's list", async () => {
    const qpi = { ...team5, team: 'チーム11', members: [{ name: '神成きゅぴ' }, { name: '鈴木ノリアキ' }, { name: 'かずのこ' }], source: `https://x.com/xprprQPI/status/${QUOTE}` };
    const { value } = await roster(qpi);
    expect(value).toMatchObject({ action: 'saved', vspo_members: ['kaminari-qpi'], sources: [`https://x.com/xprprQPI/status/${QUOTE}`, IMAGES[1]], rechecks: 1 });
  });

  it("saves from the verified post alone when X cannot show its images, and says so", async () => {
    const { isError, value } = await roster({ ...team5, source: `https://x.com/Lisa_hanabusa/status/${NO_MEDIA}` });
    expect(isError).toBe(false);
    expect(value.sources).toEqual([`https://x.com/Lisa_hanabusa/status/${NO_MEDIA}`]);
    expect(value.warnings.join(' ')).toMatch(/images/);
    expect((await saved())[0].sources).toEqual([`https://x.com/Lisa_hanabusa/status/${NO_MEDIA}`]);
  });

  it('refuses when the roster table is full, without touching it', async () => {
    const fill = app.prepare("INSERT INTO app_tournament_roster(tag,team,tier,aliases,members,sources,search,updated_ms) VALUES ('filler',?1,'','[]','[]','[]','',0)");
    for (let i = 0; i < 500; i += 100) await app.batch(Array.from({ length: 100 }, (_, j) => fill.bind('t' + (i + j))));
    const { isError, value } = await roster(team5);
    expect(isError).toBe(true);
    expect(value.errors.join(' ')).toMatch(/full/);
    expect((await app.prepare("SELECT count(*) n FROM app_tournament_roster WHERE tag <> 'filler'").first()).n).toBe(0);
    expect(await rechecks()).toEqual([]);
  });

  it('refuses without the app database or the member roster', async () => {
    expect((await roster(team5, '/fixture/no-app-db')).value.errors.join(' ')).toMatch(/retry next run/);
    expect((await roster(team5, '/fixture/no-roster')).value.errors.join(' ')).toMatch(/retry next run/);
    expect(await saved()).toEqual([]);
  });
});
