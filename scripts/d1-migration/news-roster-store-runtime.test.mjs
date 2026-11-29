import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { buildSchema } from './schema.mjs';
import { INGEST_CLOCK_SQL } from './ingest-schema.mjs';
import { YOUTUBE_CLOCK_MS } from './youtube-admission-schema.mjs';
import { reviewRecheckSchemaStatements } from './review-recheck-schema.mjs';
import { tournamentRosterSchemaStatements } from './tournament-roster-schema.mjs';

// /events reads APP_DB three ways: the roster calendar (lib/news/roster-store.ts),
// the stream-link lookup through the app_worker_stream_channel_anchor
// expression index, and the news writer's roster (cloudflare/news-mcp.ts).
// The workerd suites stub all three; this runs the actual SQL on the pinned
// APP_DB schema. Failure modes: a missing index or column fails the query (the
// page would silently drop every link); hidden streams or inactive channels
// leak in; reads scale with the stream table rather than the windows asked for.
const root = fileURLToPath(new URL('../../', import.meta.url));
const catalog = JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json', import.meta.url)));
const web = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const tools = createRequire(web.resolve('wrangler/package.json'));
const NOW = Date.parse('2026-10-08T12:00:00Z');
const stamp = (n) => new Date(n).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

test('news roster, stream links and stored refs run on the real APP_DB schema with bounded reads', async () => {
  const dir = mkdtempSync(tmpdir() + '/d1-news-roster-');
  let mf;
  try {
    const code = await tools('esbuild').build({
      stdin: {
        resolveDir: root,
        contents: [
          "export {createD1NewsRosterStore} from './apps/web/lib/news/roster-store.ts';",
          "export {APP_ROSTER_SQL,ROSTER_RECHECK_SQL} from './apps/web/cloudflare/news-mcp.ts';",
          "export {editD1TournamentRoster} from './packages/db/src/d1/correction-roster.ts';",
          "export {linkWants,pickStreamLinks,rosterKey} from './apps/web/lib/news/stream-links.ts';",
          "export {rosterMoments} from './apps/web/lib/news/roster-calendar.ts';",
        ].join('\n'),
      },
      bundle: true, write: false, format: 'esm', platform: 'node',
      nodePaths: [root + 'apps/web/node_modules', root + 'packages/db/node_modules'],
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
      plugins: [{
        name: 'web-paths',
        setup(b) {
          // The PostgreSQL twin's store selector is not under test.
          b.onResolve({ filter: /^@\/lib\/db\/native-web-context$/ }, () => ({ path: 'native', namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export function getNativeWebStore(){return null}', loader: 'js' }));
          b.onResolve({ filter: /^@\// }, async (a) => {
            const r = await b.resolve('./' + a.path.slice(2), { resolveDir: root + 'apps/web', kind: a.kind });
            return r.errors.length ? { errors: r.errors } : { path: r.path };
          });
        },
      }],
    });
    writeFileSync(dir + '/runtime.mjs', code.outputFiles[0].text);
    const r = await import(pathToFileURL(dir + '/runtime.mjs'));
    const { Miniflare, convertV4MiniflareOptions } = tools('miniflare');
    mf = new Miniflare({ ...convertV4MiniflareOptions({ cf: false, workers: [{ name: 'news-roster', modules: true,
      script: 'export default{fetch(){return new Response("offline")}}', compatibilityDate: '2026-09-01', d1Databases: { DB: 'news-roster-local' } }] }),
      telemetry: { enabled: false } });
    const d1 = await mf.getD1Database('DB');
    for (const s of buildSchema(catalog, { allowIncompleteForLocalTests: true }).statements) {
      await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL, "'" + stamp(NOW) + "'").replaceAll(YOUTUBE_CLOCK_MS, String(NOW))).run();
    }

    await d1.prepare(`INSERT INTO public__channel(id,slug,display_name,primary_platform,is_active,review_status,birthday,debut_date,x_handle,sub_x_handle,aliases,accent_color)
      VALUES (?1,'kogara-toto','Toto','youtube',1,'approved','10-10','2021-12-27','toto_kogara',NULL,'["小雀とと"]','#ffcc00'),
             (?2,'kisaragi-ren','Ren','youtube',1,'approved','04-01','2020-10-18','ren_kisaragi__','ren_sub','["如月れん"]',NULL),
             (?3,'retired','Retired','youtube',0,'approved','10-11',NULL,'retired_x',NULL,NULL,NULL),
             (?4,'pending','Pending','youtube',1,'pending','10-12',NULL,'pending_x',NULL,NULL,NULL)`).bind(id(1), id(2), id(3), id(4)).run();
    const insert = d1.prepare(`INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,actual_start_at,scheduled_start_at,is_hidden)
      VALUES (?1,?2,'youtube',?3,?4,?5,?6,?7,?8)`);
    await d1.batch([
      insert.bind(id(101), id(1), 'bdaybdaybda', '【誕生日】小雀とと生誕祭2026', 'ended', '2026-10-10T11:00:00.000000Z', null, 0),
      insert.bind(id(102), id(1), 'apexapexape', '【APEX】ランク', 'ended', '2026-10-10T03:00:00.000000Z', null, 0),
      insert.bind(id(103), id(1), 'hiddenbday1', '【誕生日】非公開', 'ended', '2026-10-10T09:00:00.000000Z', null, 1),
      insert.bind(id(104), id(2), 'anniv6anniv', '6周年記念配信', 'scheduled', null, '2026-10-18T12:00:00.000000Z', 0),
      insert.bind(id(105), id(3), 'retiredbday', '【誕生日】retired', 'ended', '2026-10-11T12:00:00.000000Z', null, 0),
    ]);
    // A long stream history outside every window: the index keeps it unread.
    await d1.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<600)
      INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,actual_start_at)
      SELECT '00000000-0000-4000-8000-'||printf('%012d',1000+i),?1,'youtube','filler'||printf('%05d',i),'【誕生日】filler','ended',
        strftime('%Y-%m-%dT%H:%M:%S.000000Z','2026-01-01T00:00:00Z','+'||i||' hours') FROM n`).bind(id(1)).run();

    let reads = 0;
    const binding = {
      prepare: (sql) => d1.prepare(sql),
      async batch(statements) {
        const out = await d1.batch(statements);
        for (const v of out) reads += v.meta?.rows_read ?? 0;
        return out;
      },
    };
    const store = r.createD1NewsRosterStore(binding);

    const calendar = await store.calendar();
    assert.deepEqual(calendar.map((c) => [c.slug, c.birthday, c.debutDate, c.aliases]), [
      ['kisaragi-ren', '04-01', '2020-10-18', ['如月れん']],
      ['kogara-toto', '10-10', '2021-12-27', ['小雀とと']],
    ]);

    const writerRoster = (await d1.prepare(r.APP_ROSTER_SQL).all()).results;
    assert.deepEqual(writerRoster.map((c) => [c.slug, c.xHandle, c.subXHandle, JSON.parse(c.aliases)]), [
      ['kisaragi-ren', 'ren_kisaragi__', 'ren_sub', ['如月れん']],
      ['kogara-toto', 'toto_kogara', null, ['小雀とと']],
    ]);

    const roster = calendar.map((c) => ({ slug: c.slug, name: { ja: c.displayName, en: c.displayName }, color: c.accentColor, avatar: c.avatarUrl, birthday: c.birthday, debutDate: c.debutDate }));
    const moments = r.rosterMoments(roster, new Date(NOW));
    assert.deepEqual(moments.map((m) => [m.type, m.at, m.years]), [
      ['birthday', '2026-10-10T00:00:00+09:00', null],
      ['anniversary', '2026-10-18T00:00:00+09:00', 6],
    ]);
    const wants = r.linkWants([], moments, new Map(calendar.map((c) => [c.slug, c.id])));
    reads = 0;
    const candidates = await store.streams(wants);
    const streamReads = reads;
    const links = r.pickStreamLinks(moments, [], candidates);
    assert.deepEqual(Object.fromEntries(links), {
      [r.rosterKey(moments[0])]: { href: '/watch/youtube/bdaybdaybda', kind: 'watch' },
      [r.rosterKey(moments[1])]: { href: '/watch/youtube/anniv6anniv', kind: 'watch' },
    });
    assert.ok(!candidates.some((c) => c.videoId === 'hiddenbday1' || c.videoId.startsWith('filler')), 'hidden or out-of-window streams leaked');
    assert.ok(streamReads > 0 && streamReads < 40, `stream lookup read ${streamReads} rows for a 606-stream table`);

    const stored = await store.storedRefs(['youtube:bdaybdaybda', 'youtube:anniv6anniv', 'youtube:hiddenbday1', 'youtube:retiredbday', 'youtube:missingvid1']);
    assert.deepEqual(stored.sort((a, b) => a.ref.localeCompare(b.ref)), [
      { ref: 'youtube:anniv6anniv', slug: 'kisaragi-ren' },
      { ref: 'youtube:bdaybdaybda', slug: 'kogara-toto' },
    ]);
    // The feed holds up to 140 items: a stored ref in 70th place still resolves.
    const many = [...Array.from({ length: 69 }, (_, i) => `youtube:miss${String(i).padStart(7, '0')}`), 'youtube:anniv6anniv'];
    assert.deepEqual(await store.storedRefs(many), [{ ref: 'youtube:anniv6anniv', slug: 'kisaragi-ren' }]);

    // news_roster's recheck (2026-11-22): the live, visible streams of a saved team's active, approved members,
    // through the slug and (channel, status) indexes, so a save reads a few rows however long the histories are.
    for (const s of reviewRecheckSchemaStatements) await d1.prepare(s.sql).run();
    await d1.batch([
      insert.bind(id(106), id(1), 'liveliveliv', '【APEX】スクリム', 'live', '2026-10-08T11:00:00.000000Z', null, 0),
      insert.bind(id(107), id(1), 'hiddenlive1', 'hidden', 'live', '2026-10-08T11:00:00.000000Z', null, 1),
      insert.bind(id(108), id(3), 'retiredlive', 'retired', 'live', '2026-10-08T11:00:00.000000Z', null, 0),
      insert.bind(id(109), id(4), 'pendinglive', 'pending', 'live', '2026-10-08T11:00:00.000000Z', null, 0),
    ]);
    const slugs = JSON.stringify(['kogara-toto', 'retired', 'pending', 'kisaragi-ren']);
    const plan = (await d1.prepare('EXPLAIN QUERY PLAN ' + r.ROSTER_RECHECK_SQL).bind(slugs, 'why').all()).results.map((p) => p.detail).join('\n');
    assert.match(plan, /public__channel_slug_idx/, plan);
    assert.match(plan, /public__stream_channel_status_idx/, plan);
    assert.doesNotMatch(plan, /^SCAN (s|c|r)\b/m, plan);
    const [queued] = await d1.batch([d1.prepare(r.ROSTER_RECHECK_SQL).bind(slugs, 'news_roster: vspogg-apex-2 チーム5')]);
    assert.deepEqual(queued.results.map((x) => x.stream_id), [id(106)]);
    assert.ok(queued.meta.rows_read > 0 && queued.meta.rows_read < 40, `recheck read ${queued.meta.rows_read} rows for a 610-stream table`);
    const [row] = (await d1.prepare('SELECT stream_id, reason FROM app_review_recheck').all()).results;
    assert.deepEqual(row, { stream_id: id(106), reason: 'news_roster: vspogg-apex-2 チーム5' });
    // Within the cooldown the stream is left out before the limit, and nothing is queued again.
    const [again] = await d1.batch([d1.prepare(r.ROSTER_RECHECK_SQL).bind(slugs, 'again')]);
    assert.deepEqual(again.results, []);
    assert.ok(again.meta.rows_read < 40, `cooling recheck read ${again.meta.rows_read} rows`);

    // The roster writer news_roster shares with the daily reviewer counts the saved rosters to enforce its 500-team
    // limit, so a save reads about N rows (an update) or 2N (a new team) with N saved: at most about 1,000 at the limit,
    // which the README's quota note states (GPT Pro round 1 of #1681).
    for (const s of tournamentRosterSchemaStatements) await d1.prepare(s.sql).run();
    const fill = d1.prepare("INSERT INTO app_tournament_roster(tag,team,tier,aliases,members,sources,search,updated_ms) VALUES ('filler',?1,'','[]','[]','[]','',0)");
    for (let i = 0; i < 400; i += 100) await d1.batch(Array.from({ length: 100 }, (_, j) => fill.bind('t' + (i + j))));
    const team = { action: 'upsert', tag: 'vspogg-apex-2', team: 'チーム5', tier: '', reason: 'news_roster', aliases: ['チーム5'],
      members: [{ name: '英リサ', role: '' }], sources: ['https://x.com/n0ah_kurumi/status/2123258711292752031'] };
    reads = 0;
    assert.equal((await r.editD1TournamentRoster(binding, team)).status, 'applied');
    const insertReads = reads;
    reads = 0;
    assert.equal((await r.editD1TournamentRoster(binding, { ...team, members: [{ name: '英リサ', role: 'IGL' }] })).status, 'applied');
    const updateReads = reads;
    reads = 0;
    assert.equal((await r.editD1TournamentRoster(binding, { ...team, members: [{ name: '英リサ', role: 'IGL' }] })).status, 'unchanged');
    const sameReads = reads;
    console.log(`roster writer rows read with 400 saved: new team ${insertReads}, update ${updateReads}, unchanged ${sameReads}`);
    assert.ok(insertReads <= 2 * 401 + 20, `a new team read ${insertReads} rows`);
    assert.ok(updateReads <= 401 + 20 && sameReads <= 401 + 20, `an update read ${updateReads}, an unchanged save ${sameReads}`);
  } finally {
    await mf?.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
