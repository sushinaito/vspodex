import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { externalStreamer } from './schema';
// Load the actual renderer at runtime without pulling web source into DB rootDir.
const rendererPath = new URL('../../../apps/web/lib/security/external-href.ts', import.meta.url).href;
const { safeExternalHref } = await import(rendererPath) as { safeExternalHref: (url: string) => string | null };

const migration = readFileSync(new URL('../migrations/0100_reject_wrong_kamito_account.sql', import.meta.url), 'utf8');
const browserEquivalentUrls = [
  'https://www.youtube.com:/@KamitoChannel',
  String.raw`https://www.youtube.com\@KamitoChannel`,
  'https://www.%79outube.com/@KamitoChannel',
  'https://www.%59outube.com/@KamitoChannel',
  'https:///www.youtube.com/@KamitoChannel',
  'https:www.youtube.com/@KamitoChannel',
  String.raw`https:\\www.youtube.com\@KamitoChannel`,
  'https:////www.youtube.com/@KamitoChannel',
  'https://%77%77%77%2eyoutube%2ecom/@KamitoChannel',
  'https://ｗｗｗ.youtube.com/@KamitoChannel',
  'https://www.you\u00ADtube.com/@KamitoChannel',
  'https://www.%EF%BD%99outube.com/@KamitoChannel',
];
const equivalentBlockedUrls = [
  ...browserEquivalentUrls,
  'https://www.youtube.com/@%4bamitoChannel',
  'https://www.youtube.com/%40KamitoChannel',
  'https://www.youtube.com/@Kami%74oChannel',
  'https://www.youtube.com:443/@KamitoChannel',
  'http://www.youtube.com:80/@KamitoChannel',
  'https://www.youtube.com:00443/channel/UCupdgQGFa4Rw7mklVk7wwYg',
  'https://www.youtube.com/./@KamitoChannel',
  'https://www.youtube.com/../@KamitoChannel',
  'https://www.youtube.com/unrelated/../@KamitoChannel',
  'https://www.youtube.com/%2e/@KamitoChannel',
  'https://www.youtube.com/x/%2e%2e/channel/UCupdgQGFa4Rw7mklVk7wwYg',
  'https://www.youtube.com:443/channel/./UCupdgQGFa4Rw7mklVk7wwYg',
];
const db = new PGlite();
beforeAll(async () => {
  await db.exec(`CREATE TABLE external_streamer (
    raw_name text NOT NULL, platform text, platform_channel_id text,
    platform_handle text, secondary_platform text, secondary_channel_id text,
    secondary_handle text, channel_url text, secondary_channel_url text
  )`);
  await db.exec(migration);
}, 20_000);
afterAll(() => db.close());

describe('wrong Kamito account database guard', () => {
  it.each(browserEquivalentUrls)('confirms renderer normalization of %s', url => {
    expect(safeExternalHref(url)).toBe('https://www.youtube.com/@KamitoChannel');
  });
  it.each([
    { platform: 'youtube', platform_handle: 'KamitoChannel' },
    { platform: 'youtube', platform_handle: ' @KAMITOCHANNEL ' },
    { platform_channel_id: 'UCupdgQGFa4Rw7mklVk7wwYg' },
    { platform_handle: '@UCupdgQGFa4Rw7mklVk7wwYg' },
    { secondary_handle: 'UCupdgQGFa4Rw7mklVk7wwYg' },
    { channel_url: 'https://www.youtube.com/@UCupdgQGFa4Rw7mklVk7wwYg' },
    { channel_url: 'https://www.youtube.com/KamitoChannel' },
    { secondary_platform: 'youtube', secondary_handle: 'KamitoChannel' },
    { secondary_channel_id: 'UCupdgQGFa4Rw7mklVk7wwYg' },
    { platform: 'youtube', raw_name: '@KamitoChannel' },
    { raw_name: 'UCupdgQGFa4Rw7mklVk7wwYg' },
    { channel_url: 'https://www.youtube.com/@KamitoChannel' },
    { channel_url: 'https://youtube.com/channel/UCupdgQGFa4Rw7mklVk7wwYg/videos' },
    { channel_url: 'https://m.youtube.com/c/KamitoChannel?foo=1' },
    { channel_url: 'http://www.youtube.com/user/KamitoChannel#about' },
    ...['channel_url', 'secondary_channel_url'].flatMap((column) => [
      'https://www.youtube.com/@KamitoChannel',
      ' https://www.youtube.com/@KamitoChannel',
      '\t\nhttps://www.youtube.com/@KamitoChannel\r\n',
      '\x01https://www.youtube.com/channel/UCupdgQGFa4Rw7mklVk7wwYg',
      'https://www.youtube.com/@Kami\ttoChannel',
      ...equivalentBlockedUrls,
    ].map((url) => ({ [column]: url }))),
  ])('rejects direct writes: %j', async (fields) => {
    const row = { raw_name: 'candidate', ...fields };
    const entries = Object.entries(row);
    await expect(db.query(`INSERT INTO external_streamer (${entries.map(([k]) => k).join(',')})
      VALUES (${entries.map((_, i) => `$${i + 1}`).join(',')})`, entries.map(([,v]) => v)))
      .rejects.toMatchObject({ code: '23514', constraint: 'external_streamer_wrong_kamito_account_check' });
  });
  it('preserves the real account, its Twitch identity, and platform-scoped names', async () => {
    await db.exec(`INSERT INTO external_streamer(raw_name,platform,platform_channel_id,platform_handle,
      secondary_platform,secondary_channel_id,secondary_handle,channel_url) VALUES
      ('kamito_jp','twitch','214410049','kamito_jp','youtube','UCgYCMluaLpERsyNXlPOvBtA','-kamitochannel-2486','https://www.twitch.tv/kamito_jp'),
      ('separate-twitch','twitch',NULL,'kamitochannel',NULL,NULL,NULL,'https://www.twitch.tv/kamitochannel'),
      ('unknown',NULL,NULL,NULL,NULL,NULL,NULL,NULL)`);
    expect((await db.query('SELECT * FROM external_streamer')).rows).toHaveLength(3);
  });
  it('rejects poisoning the secondary slot of an existing identity', async () => {
    await expect(db.exec(`UPDATE external_streamer SET secondary_platform='youtube',
      secondary_channel_id='UCupdgQGFa4Rw7mklVk7wwYg' WHERE raw_name='kamito_jp'`))
      .rejects.toMatchObject({ code: '23514' });
  });
  it.each(['channel_url', 'secondary_channel_url'])('rejects URL-only poisoning of %s with valid account keys', async (column) => {
    await expect(db.query(`UPDATE external_streamer SET ${column}=$1 WHERE raw_name='kamito_jp'`,
      [' \t\nhttps://www.youtube.com/@KamitoChannel']))
      .rejects.toMatchObject({ code: '23514', constraint: 'external_streamer_wrong_kamito_account_check' });
    const row = (await db.query<{ secondary_channel_id: string }>(
      `SELECT secondary_channel_id FROM external_streamer WHERE raw_name='kamito_jp'`)).rows[0];
    expect(row?.secondary_channel_id).toBe('UCgYCMluaLpERsyNXlPOvBtA');
  });
  it.each(['channel_url', 'secondary_channel_url'].flatMap(column =>
    equivalentBlockedUrls.map(url => ({ column, url }))))('rejects equivalent URL-only update: %j', async ({ column, url }) => {
    await expect(db.query(`UPDATE external_streamer SET ${column}=$1 WHERE raw_name='kamito_jp'`, [url]))
      .rejects.toMatchObject({ code: '23514', constraint: 'external_streamer_wrong_kamito_account_check' });
  });
  it.each([
    'https://www.youtube.com:443/@-kamitochannel-2486',
    'http://www.youtube.com:80/@-kamitochannel-2486',
    'https://www.youtube.com/./@-kamitochannel-2486',
    'https://www.youtube.com/x/../channel/UCgYCMluaLpERsyNXlPOvBtA',
    'https://www.youtube.com/%2e/@-kamitochannel-2486',
    'https://www.youtube.com/@KamitoChannelOther',
    'https://www.youtube.com/watch?v=other&ref=/@KamitoChannel',
    'https://www.youtube.com.evil.example/@KamitoChannel',
    'https://www.youtube.com/#/@KamitoChannel',
    ...browserEquivalentUrls.map(url => url.replace('@KamitoChannel', '@-kamitochannel-2486')),
    'https://www.%65xample.com/@KamitoChannel',
  ])('allows distinct account URLs or non-account references: %s', async url => {
    await db.query(`UPDATE external_streamer SET channel_url=$1, secondary_channel_url=$1 WHERE raw_name='kamito_jp'`, [url]);
  });
  it('allows canonical URLs in either slot, including whitespace', async () => {
    await db.query(`UPDATE external_streamer SET channel_url=$1, secondary_channel_url=$2 WHERE raw_name='kamito_jp'`,
      [' https://www.twitch.tv/kamito_jp', '\thttps://www.youtube.com/@-kamitochannel-2486\n']);
  });
  it('covers renderer-equivalent scheme, separator and host encoding classes', async () => {
    const host = 'www.youtube.com';
    const hosts = [host, ...Array.from(host, (_, i) =>
      host.slice(0, i) + '%' + host.charCodeAt(i).toString(16) + host.slice(i + 1))];
    let checked = 0;
    for (const host of hosts) for (const separators of ['', '/', '//', '///', String.raw`\\`]) {
      const url = `https:${separators}${host}/@KamitoChannel`;
      expect(safeExternalHref(url)).toBe('https://www.youtube.com/@KamitoChannel');
      const result = await db.query<{ blocked: boolean }>(
        'SELECT public.is_blocked_kamito_account_url($1) AS blocked', [url]);
      expect(result.rows[0]?.blocked, url).toBe(true);
      checked++;
    }
    expect(checked).toBe(80);
  });
  it('bounds oversized URLs and handles malformed escapes without errors', async () => {
    for (const url of ['https://example.com/%00', 'https://example.com/%GG', 'https://example.com/%ff', '', null]) {
      const result = await db.query<{ blocked: boolean }>('SELECT public.is_blocked_kamito_account_url($1) AS blocked', [url]);
      expect(result.rows[0]?.blocked).toBe(false);
    }
    for (const column of ['channel_url', 'secondary_channel_url']) {
      await expect(db.query(`UPDATE external_streamer SET ${column}=$1 WHERE raw_name='kamito_jp'`, ['https://example.com/' + 'a'.repeat(8192)]))
        .rejects.toMatchObject({ code: '23514', constraint: 'external_streamer_wrong_kamito_account_check' });
    }
  });
  it('replays without removing valid data and agrees with Drizzle', async () => {
    await db.exec(migration);
    const constraint = getTableConfig(externalStreamer).checks.find(c => c.name === 'external_streamer_wrong_kamito_account_check')!;
    const sql = new PgDialect().sqlToQuery(constraint.value).sql;
    const normalized = (s: string) => s.replace(/"external_streamer"\."([a-z_]+)"/g, '$1').replace(/\s+/g,' ').trim();
    expect(normalized(sql)).toBe(normalized(migration.split('CHECK (\n')[1]!.split('\n);')[0]!));
  });
});
