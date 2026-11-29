// @vitest-environment node
// migrations/news/0005.sql against a real local D1 (Miniflare) that already holds
// 0001–0004 and live-shaped rows. 0005 widens three CHECKed columns of news_item
// (SQLite cannot alter a CHECK: each is added anew, copied, dropped and renamed) and
// rebuilds news_link_check. Failure modes and expected outcomes:
//  - a stored item, source, picture state or page read is lost or changed → every row and
//    value is kept; only the revision of rows whose links were copied moves on by one
//  - dropping and re-adding columns cascades into news_source → every source is kept
//  - the revision, published-item or source-cap trigger, or an index, is gone → all still enforce
//  - an old writer's read across the migration commits stale state → its write fails on revision
//  - the wider CHECKs admit anything beyond the new hosts and forms → refused
//  - a store link, YouTube or Twitch video reference written by the old code → still admitted
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newsMigrations } from './news-migrations.testlib.mjs';

const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire('miniflare');

let mf;
let db;
const all = async (sql, ...binds) => (await db.prepare(sql).bind(...binds).all()).results;
const run = async (sql, ...binds) => {
  try {
    await db.prepare(sql).bind(...binds).run();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
};
const AT = '2026-10-09T03:00:00Z';
const ITEM_COLUMNS = `id, kind, importance, title, summary, members, starts_at, ends_at, image_url, stream_ref, status, withdraw_reason,
  last_posted_at, created_at, updated_at, revision, link_url, link_image_url, wording_hash, image_origin, media_failures, media_checked_at, media_after`;
const insertItem = (id, values) => run(
  `INSERT INTO news_item (id, kind, importance, title, summary, members, starts_at, ends_at, image_url, stream_ref, status, withdraw_reason,
     last_posted_at, created_at, updated_at, revision, link_url, link_image_url, wording_hash, image_origin, media_failures, media_checked_at, media_after)
   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)`,
  id, values.kind ?? 'merch', values.importance ?? 2, values.title ?? '{"en":"t"}', values.summary ?? '{"en":"s"}', values.members ?? '[]',
  values.startsAt ?? null, values.endsAt ?? null, values.imageUrl ?? null, values.streamRef ?? null, values.status ?? 'published',
  values.withdrawReason ?? null, values.lastPostedAt ?? AT, AT, AT, values.revision ?? 0, values.linkUrl ?? null, values.linkImageUrl ?? null,
  values.wordingHash ?? null, values.imageOrigin ?? null, values.mediaFailures ?? 0, values.mediaCheckedAt ?? null, values.mediaAfter ?? null);

// Shaped like production NEWS_DB on 2026-10-09: a store link with its CDN image and a YouTube
// reference, a Twitch VOD, a plain item with X media state, and a withdrawn item.
const ROWS = {
  'x-2107789284493393969': {
    title: '{"ja":"グッズ","en":"Merch"}', members: '["yakumo-beni"]', endsAt: '2026-10-09T14:59:00Z', imageUrl: 'https://pbs.twimg.com/media/A.jpg',
    streamRef: 'youtube:qmNvXrykAJs', revision: 3, linkUrl: 'https://store.vspo.jp/en/products/vspo-look-clip-kaigidesu-tee',
    linkImageUrl: 'https://store.vspo.jp/cdn/shop/files/1_kai.png?v=1790576685&width=960', wordingHash: 'a'.repeat(64), imageOrigin: 'own',
  },
  'x-2107757840760738134': { kind: 'stream', startsAt: '2026-10-10T11:00:00Z', streamRef: 'twitch:2581234567', revision: 1 },
  'x-2108392436691271901': {
    imageUrl: 'https://pbs.twimg.com/profile_images/1/a_400x400.jpg', imageOrigin: 'account', mediaFailures: 2,
    mediaCheckedAt: '2026-10-09T02:00:00Z', mediaAfter: '2026-10-08T00:00:00Z', revision: 5,
  },
  'x-2107410542428106810': { status: 'withdrawn', withdrawReason: 'Fan post', importance: 1, revision: 2 },
};
const SOURCES = [
  ['2107789284493393969', 'x-2107789284493393969', 'Vspo77', '2026-10-07T04:00:00Z', 1, 1],
  ['2108120223857684787', 'x-2107789284493393969', 'Vspo77', '2026-10-08T09:00:03Z', 1, 0],
  ['2107757840760738134', 'x-2107757840760738134', 'Xross_Stars', '2026-10-07T09:00:04Z', 0, 1],
  ['2108392436691271901', 'x-2108392436691271901', 'GALLERIA_GM', '2026-10-09T01:00:00Z', 0, 1],
  ['2107410542428106810', 'x-2107410542428106810', 'some_fan', '2026-10-06T10:00:01Z', 0, 0],
];
const CHECK_ROW = ['https://store.vspo.jp/en/products/down', '0f0e0d0c-0b0a-4908-8706-050403020100', '2026-10-09T02:30:00Z', 2,
  'https://store.vspo.jp/cdn/shop/files/kept.png?width=960'];

let before;
let beforeSources;
let beforeChecks;

beforeAll(async () => {
  mf = new Miniflare({ ...convertV4MiniflareOptions({
    cf: false,
    workers: [{ name: 'news-migration-0005', modules: true, script: 'export default { fetch() { return new Response(null, { status: 204 }); } };',
      compatibilityDate: '2026-09-01', d1Databases: { NEWS_DB: 'news-migration-0005' } }],
  }), telemetry: { enabled: false } });
  db = await mf.getD1Database('NEWS_DB');
  for (const statement of newsMigrations('0004')) await db.exec(statement);
  for (const [id, values] of Object.entries(ROWS)) {
    // Withdrawn items were published first: sources are only written to published items.
    const status = values.status;
    expect(await insertItem(id, { ...values, status: 'published' })).toEqual({ ok: true });
    for (const s of SOURCES.filter((r) => r[1] === id)) {
      expect(await run('INSERT INTO news_source (status_id, item_id, handle, posted_at, official, media_answered) VALUES (?1, ?2, ?3, ?4, ?5, ?6)', ...s)).toEqual({ ok: true });
    }
    if (status === 'withdrawn') {
      expect(await run("UPDATE news_item SET status = 'withdrawn', withdraw_reason = ?2, revision = revision + 1 WHERE id = ?1", id, values.withdrawReason)).toEqual({ ok: true });
    }
  }
  expect(await run('INSERT INTO news_link_check (link_url, read_id, checked_at, failures, image) VALUES (?1, ?2, ?3, ?4, ?5)', ...CHECK_ROW)).toEqual({ ok: true });
  expect(await run("INSERT INTO news_call_budget (kind, day, used) VALUES ('store', '2026-10-09', 7)")).toEqual({ ok: true });
  before = await all(`SELECT ${ITEM_COLUMNS} FROM news_item ORDER BY id`);
  beforeSources = await all('SELECT * FROM news_source ORDER BY status_id');
  beforeChecks = await all('SELECT * FROM news_link_check ORDER BY link_url');
  const fresh = newsMigrations().slice(newsMigrations('0004').length);
  expect(fresh.length).toBeGreaterThan(0);
  for (const statement of fresh) await db.exec(statement);
}, 60_000);
afterAll(async () => { await mf?.dispose(); });

describe('news migration 0005', () => {
  it('keeps every item value, moving on only the revision of rows whose links were copied', async () => {
    const after = await all(`SELECT ${ITEM_COLUMNS} FROM news_item ORDER BY id`);
    const copied = (row) => row.stream_ref !== null || row.link_url !== null || row.link_image_url !== null;
    expect(after).toEqual(before.map((row) => ({ ...row, revision: row.revision + (copied(row) ? 1 : 0) })));
    expect(after.filter((row, i) => row.revision !== before[i].revision).map((row) => row.id).sort())
      .toEqual(['x-2107757840760738134', 'x-2107789284493393969']);
  });

  it('keeps every source, page read and budget row', async () => {
    expect(await all('SELECT * FROM news_source ORDER BY status_id')).toEqual(beforeSources);
    expect(await all('SELECT * FROM news_link_check ORDER BY link_url')).toEqual(beforeChecks);
    expect(await all('SELECT kind, day, used FROM news_call_budget')).toEqual([{ kind: 'store', day: '2026-10-09', used: 7 }]);
    expect(await all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('keeps the triggers, indexes and the old writers\' optimistic concurrency', async () => {
    const schema = await all("SELECT type, name FROM sqlite_master WHERE type IN ('index', 'trigger') AND name NOT LIKE 'sqlite_%' ORDER BY name");
    expect(schema).toEqual(expect.arrayContaining([
      { type: 'index', name: 'news_item_ends' }, { type: 'index', name: 'news_item_feed' }, { type: 'index', name: 'news_item_recent' },
      { type: 'index', name: 'news_item_starts' }, { type: 'index', name: 'news_source_item' },
      { type: 'trigger', name: 'news_item_revision' }, { type: 'trigger', name: 'news_source_cap' }, { type: 'trigger', name: 'news_source_published' },
    ]));
    // A writer that read revision 3 before the migration names 4, which the copy already used.
    const stale = await run("UPDATE news_item SET summary = '{\"en\":\"stale\"}', revision = 4 WHERE id = 'x-2107789284493393969'");
    expect(stale).toMatchObject({ ok: false, error: expect.stringMatching(/news_item revision conflict/) });
    expect(await run("UPDATE news_item SET summary = '{\"en\":\"fresh\"}', revision = 5 WHERE id = 'x-2107789284493393969'")).toEqual({ ok: true });
    const withdrawnSource = await run("INSERT INTO news_source (status_id, item_id, handle, posted_at, official) VALUES ('2107410542428106811', 'x-2107410542428106810', 'a', ?1, 0)", AT);
    expect(withdrawnSource).toMatchObject({ ok: false, error: expect.stringMatching(/news_source item not published/) });
    // The column order changed, the names did not: the feed's named reads still work.
    expect(await all("SELECT stream_ref AS streamRef, link_url AS linkUrl, coalesce(link_image_url, image_url) AS imageUrl FROM news_item WHERE id = 'x-2107789284493393969'"))
      .toEqual([{ streamRef: 'youtube:qmNvXrykAJs', linkUrl: ROWS['x-2107789284493393969'].linkUrl, imageUrl: ROWS['x-2107789284493393969'].linkImageUrl }]);
  });

  it('admits the new link-out streams and the event and ticket pages with their own images', async () => {
    let n = 1000000000000000100n;
    const ok = (values) => insertItem(`x-${++n}`, values);
    for (const streamRef of ['twitcasting:uruha_ichinose', 'twitcasting:c:vspo_test', 'twitcasting:uruha_ichinose/movie/812345678',
      'niconico:lv348123456', 'twitch-channel:kagasumire', 'youtube:qmNvXrykAJs', 'twitch:2581234567',
      `twitcasting:${'a'.repeat(40)}/movie/123456789012345`]) {
      expect(await ok({ streamRef }), streamRef).toEqual({ ok: true });
    }
    for (const [linkUrl, linkImageUrl] of [
      ['https://event.vspo.jp/vspo-festival-2025/', 'https://event.vspo.jp/vspo-festival-2025/assets/images/common/ogp.jpg'],
      ['https://vspo.zaiko.io/e/tachibanahinano-p', 'https://media.zaiko.io/zaiko/pf_1/1_4bapudc3tx5k8ob80we2c'],
      ['https://vspo.zaiko.io/ja/e/tachibanahinano-p', null],
      ['https://store.vspo.jp/en/products/x', 'https://store.vspo.jp/cdn/shop/files/x.png?width=960'],
    ]) expect(await ok({ linkUrl, linkImageUrl }), linkUrl).toEqual({ ok: true });
    for (const [link, image] of [
      ['https://event.vspo.jp/x/', 'https://media.zaiko.io/zaiko/pf_1/a'],
      ['https://vspo.zaiko.io/e/x', 'https://event.vspo.jp/x/ogp.jpg'],
    ]) {
      // Each page's image host is the writer's rule; the column admits any of the three image hosts.
      expect(await ok({ linkUrl: link, linkImageUrl: image }), `${link} ${image}`).toEqual({ ok: true });
    }
    expect(await run('INSERT INTO news_link_check (link_url, read_id, checked_at, failures, image) VALUES (?1, ?2, ?3, 0, ?4)',
      'https://vspo.zaiko.io/e/tachibanahinano-p', '1f0e0d0c-0b0a-4908-8706-050403020100', AT, 'https://media.zaiko.io/zaiko/pf_1/1_x')).toEqual({ ok: true });
    expect(await run('INSERT INTO news_link_check (link_url, read_id, checked_at, failures, image) VALUES (?1, ?2, ?3, 1, NULL)',
      'https://event.vspo.jp/vspo-festival-2025/', '2f0e0d0c-0b0a-4908-8706-050403020100', AT)).toEqual({ ok: true });
  });

  it('refuses anything else, even if the writer were bypassed', async () => {
    let n = 1000000000000000200n;
    const refused = async (values, label) =>
      expect(await insertItem(`x-${++n}`, values), label).toMatchObject({ ok: false, error: expect.stringMatching(/CHECK constraint/) });
    for (const streamRef of ['twitcasting:', 'twitcasting:a b', 'twitcasting:<x>', 'niconico:sm9', 'niconico:lv', 'twitch-channel:',
      'twitch-channel:a/b', 'kick:someone', 'javascript:alert(1)', `twitcasting:${'a'.repeat(80)}`]) await refused({ streamRef }, streamRef);
    for (const linkUrl of ['https://example.com/x', 'http://event.vspo.jp/x', 'https://l-tike.zaiko.io/e/x', 'https://event.vspo.jp.example.com/x',
      `https://event.vspo.jp/${'a'.repeat(300)}`]) await refused({ linkUrl }, linkUrl);
    for (const linkImageUrl of [
      'https://example.com/x.png', 'https://media.zaiko.io/other/x', 'http://event.vspo.jp/x.png', 'https://event.vspo.jp.example.com/x.png',
      'https://event.vspo.jp/x/../y.png', 'https://event.vspo.jp/x/%2e%2e/y.png', 'https://media.zaiko.io/zaiko/../x', 'https://event.vspo.jp/x/.',
      'https://store.vspo.jp/cdn/shop/../../account',
    ]) await refused({ linkUrl: 'https://event.vspo.jp/x/', linkImageUrl }, linkImageUrl);
    const check = (link, image) => run('INSERT INTO news_link_check (link_url, read_id, checked_at, failures, image) VALUES (?1, ?2, ?3, 1, ?4)',
      link, `${String(++n).slice(-8)}-0b0a-4908-8706-050403020100`, AT, image);
    expect(await check('https://example.com/x', null)).toMatchObject({ ok: false, error: expect.stringMatching(/CHECK constraint/) });
    expect(await check('https://event.vspo.jp/y/', 'https://example.com/x.png')).toMatchObject({ ok: false, error: expect.stringMatching(/CHECK constraint/) });
  });
});
