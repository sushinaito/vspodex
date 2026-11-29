import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, sql, withQueryDeadline, youtubeWebsubTopic } from '@tsukimi/db';
import { YouTubeAdapter, youtubeAdapter } from '@tsukimi/platform';
import { refreshOneChannel } from '../cli/refresh-channel-playlists';
import { reconcilePlaylistItems } from './playlist-reconcile';
import { renewalCandidates } from './websub-renewal-policy';

const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw new Error('TSUKIMI_TEST_DATABASE_URL required');
const url = new URL(rawUrl);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  || url.pathname !== '/tsukimi_pr_test' || url.search || url.hash) throw new Error('Refusing non-disposable database');
const admin = postgres(rawUrl, { max: 1, prepare: false, ssl: false });
const dbi = createDb(rawUrl, { max: 1 });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const externalPlaylistId = 'PLoeu5jm0_o0ThkoZkuoMRyAN4AZ-FhErt';
const playlistId = id(1), channelId = id(2), streamId = id(3);
const signal = () => new AbortController().signal;
const now = new Date('2026-09-19T00:00:00Z');
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
const item = (position: number, video = `video-${position}`) => ({ playlistId, position, platformVideoId: video, title: video, thumbnailUrl: null, streamId: null as string | null });
let created = false;
beforeAll(async () => {
  const [tables] = await admin`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'`;
  if (tables!.n) throw new Error('Refusing to overwrite disposable public objects');
  await admin.unsafe(`CREATE TYPE platform AS ENUM('youtube','twitch');
    CREATE TABLE channel(id uuid PRIMARY KEY); CREATE TABLE stream(id uuid PRIMARY KEY);
    CREATE TABLE channel_platform_link(id uuid PRIMARY KEY,platform platform,platform_channel_id text,
      websub_expires_at timestamptz,websub_subscribe_attempted_at timestamptz);
    CREATE TABLE clip_channel(LIKE channel_platform_link INCLUDING ALL,review_status text);
    CREATE TABLE websub_subscription(callback_kind text,platform_channel_id text,topic text,PRIMARY KEY(callback_kind,platform_channel_id));`);
  created = true;
  await admin.unsafe(readFileSync(new URL('../../../../packages/db/migrations/0024_channel_playlists.sql', import.meta.url), 'utf8'));
  await admin`INSERT INTO channel VALUES(${channelId})`;
  await admin`INSERT INTO stream VALUES(${streamId})`;
  await admin`INSERT INTO channel_playlist(id,channel_id,platform,platform_playlist_id,title) VALUES(${playlistId},${channelId},'youtube',${externalPlaylistId},'Test')`;
});
beforeEach(async () => { await admin.unsafe('TRUNCATE channel_playlist_item,channel_platform_link,clip_channel,websub_subscription'); });
afterAll(async () => {
  try { if (created) await admin.unsafe('DROP TABLE channel_playlist_item,channel_playlist,channel,stream,channel_platform_link,clip_channel,websub_subscription; DROP TYPE platform'); }
  finally { await dbi.$client.end({ timeout: 1 }); await admin.end({ timeout: 1 }); }
});

const reconcile = (items: ReturnType<typeof item>[]) => reconcilePlaylistItems(dbi, playlistId, items, signal());
const rows = () => admin`SELECT position,platform_video_id,stream_id,title,xmin::text AS version FROM channel_playlist_item ORDER BY position`;
const candidates = (at = now) => dbi.execute<{ kind: string; id: string; platformChannelId: string }>(renewalCandidates(at, 8 * 3600_000, 7 * 86400_000));
async function clip(n: number, expiry: string | null, attempted: string | null) {
  await admin`INSERT INTO clip_channel VALUES(${id(n)},'youtube',${`UC${n}`},${expiry},${attempted},'approved')`;
}

describe('playlist change-aware reconciliation', () => {
  it.each(['metadata-null','metadata-wrong-id','empty-items-contradiction','empty-list-contradiction'])('preserves stored items and visibility after %s', async (scenario) => {
    await admin`UPDATE channel_playlist SET is_hidden=false WHERE id=${playlistId}`;
    await reconcile([item(0), item(1)]);
    const before = await rows();
    const adapter = new YouTubeAdapter({apiKeys:['fixture'],fetch:async(input)=>{
      const request = new URL(String(input));
      const response = request.searchParams.has('channelId')
        ? scenario==='empty-list-contradiction' ? {items:[],pageInfo:{totalResults:3}} : {items:[{id:externalPlaylistId,snippet:{title:'Test'}}]}
        : request.pathname.endsWith('/playlistItems') ? {items:[],pageInfo:{totalResults:3}}
        : {items:[scenario==='metadata-null' ? null : {id:scenario==='metadata-wrong-id' ? 'wrong' : externalPlaylistId}]};
      return new Response(JSON.stringify(response));
    }});
    const list=vi.spyOn(youtubeAdapter,'fetchChannelPlaylists').mockImplementation(adapter.fetchChannelPlaylists.bind(adapter));
    const snapshot=vi.spyOn(youtubeAdapter,'fetchPlaylist').mockImplementation(adapter.fetchPlaylist.bind(adapter));
    try {
      await expect(refreshOneChannel(dbi,{channelId,platformChannelId:'UCfixture',slug:'fixture'},{signal:signal()})).rejects.toThrow('incomplete');
      expect(await rows()).toEqual(before);
      expect((await admin`SELECT is_hidden FROM channel_playlist WHERE id=${playlistId}`)[0]!.is_hidden).toBe(false);
    } finally {list.mockRestore();snapshot.mockRestore();}
  });
  it('rejects repeated playlist identities across pages and preserves omitted playlist visibility', async () => {
    const secondId=id(999);
    await admin`INSERT INTO channel_playlist(id,channel_id,platform,platform_playlist_id,title) VALUES(${secondId},${channelId},'youtube','PLsecond-fixture','Other')`;
    await reconcile([item(0)]);
    const before=await rows();
    let requests=0;
    const adapter=new YouTubeAdapter({apiKeys:['fixture'],fetch:async()=>new Response(JSON.stringify({items:[{id:externalPlaylistId,snippet:{title:'Test'}}],pageInfo:{totalResults:2},...(requests++===0?{nextPageToken:'next'}:{})}))});
    const list=vi.spyOn(youtubeAdapter,'fetchChannelPlaylists').mockImplementation(adapter.fetchChannelPlaylists.bind(adapter));
    try {
      await expect(refreshOneChannel(dbi,{channelId,platformChannelId:'UCfixture',slug:'fixture'},{signal:signal()})).rejects.toThrow('duplicate channel playlist identities');
      expect(requests).toBe(2); expect(await rows()).toEqual(before);
      expect((await admin`SELECT is_hidden FROM channel_playlist WHERE id=${secondId}`)[0]!.is_hidden).toBe(false);
    } finally {list.mockRestore();await admin`DELETE FROM channel_playlist WHERE id=${secondId}`;}
  });
  it('does zero row rewrites for an unchanged snapshot and preserves repeated video appearances', async () => {
    const snapshot = [item(0, 'repeat'), item(1, 'repeat'), item(4)];
    expect(await reconcile(snapshot)).toEqual({ changed: 3, removed: 0 });
    const before = await rows();
    expect(await reconcile(snapshot)).toEqual({ changed: 0, removed: 0 });
    expect(await rows()).toEqual(before);
  });
  it('updates ordering, nullable metadata and newly resolved identities; deletes only missing positions', async () => {
    await reconcile([item(0), item(1), item(4)]);
    expect(await reconcile([{ ...item(0, 'video-1'), streamId }, { ...item(1, 'video-0'), title: 'new title' }]))
      .toEqual({ changed: 2, removed: 1 });
    expect(await rows()).toMatchObject([{ position: 0, platform_video_id: 'video-1', stream_id: streamId }, { position: 1, title: 'new title' }]);
  });
  it('accepts an authoritative empty snapshot, but refuses duplicates and oversized input without writes', async () => {
    await reconcile([item(0)]);
    await expect(reconcile([item(0), item(0)])).rejects.toThrow('Invalid authoritative');
    await expect(reconcile(Array.from({ length: 201 }, (_, i) => item(i)))).rejects.toThrow('Invalid authoritative');
    expect(await rows()).toHaveLength(1);
    expect(await reconcile([])).toEqual({ changed: 0, removed: 1 });
  });
  it('rolls back deletions if the insert fails', async () => {
    await reconcile([item(0), item(2)]);
    await expect(reconcile([{ ...item(0), streamId: id(999) }])).rejects.toThrow();
    expect(await rows()).toHaveLength(2);
  });
  it('cancels a blocked parent lock and releases the pool without late mutation', async () => {
    await reconcile([item(0)]);
    await admin.unsafe('BEGIN');
    await admin`SELECT id FROM channel_playlist WHERE id=${playlistId} FOR UPDATE`;
    try {
      await expect(withQueryDeadline(100, (ownedSignal) => reconcilePlaylistItems(dbi, playlistId, [], ownedSignal)))
        .rejects.toThrow('exceeded');
      // Keep the external lock held: releasing it first only proves eventual
      // cleanup, not cancellation returning the sole pool slot.
      expect(await withQueryDeadline(1500, () => dbi.execute(sql`SELECT 1 AS n`)))
        .toMatchObject([{ n: 1 }]);
    } finally { await admin.unsafe('ROLLBACK'); }
    await dbi.$client`SELECT 1`;
    expect(await rows()).toHaveLength(1);
  });
});

describe('renewal selection in real PostgreSQL', () => {
  it('persistent expired failures cannot monopolize live leases or untouched backlog across passes', async () => {
    for (let n = 100; n < 250; n++) await clip(n, ago(1440), ago(90));
    await clip(300, null, null);
    await admin`INSERT INTO channel_platform_link VALUES(${id(301)},'youtube','UCtalent',${ago(-60)},${ago(90)})`;
    const attempted = new Set<string>();
    for (let pass = 0; pass < 6; pass++) {
      const at = new Date(now.getTime() + pass * 30 * 60_000);
      const selected = await candidates(at);
      expect(selected.length).toBeLessThanOrEqual(50);
      if (pass === 0) expect(selected.slice(0,2).map(r => r.platformChannelId)).toEqual(['UCtalent','UC300']);
      for (const row of selected) {
        attempted.add(row.platformChannelId);
        if (row.kind === 'clips') await admin`UPDATE clip_channel SET websub_subscribe_attempted_at=${at} WHERE id=${row.id}`;
        else await admin`UPDATE channel_platform_link SET websub_subscribe_attempted_at=${at},websub_expires_at=${new Date(at.getTime()+24*3600_000)} WHERE id=${row.id}`;
      }
    }
    expect(attempted.has('UCtalent')).toBe(true); expect(attempted.has('UC300')).toBe(true);
    expect(attempted.size).toBe(152);
  });
  it('shares the cap across both lanes, puts urgent leases first, and untouched backlog ahead of retried backlog', async () => {
    for (let n = 10; n < 70; n++) await clip(n, null, ago(90));
    await clip(80, null, null);
    await clip(81, ago(-60), ago(90));
    await admin`INSERT INTO channel_platform_link VALUES(${id(90)},'youtube','UCtalent',${ago(-30)},${ago(90)})`;
    const selected = await candidates();
    expect(selected).toHaveLength(50);
    expect(selected.slice(0, 3).map((r) => r.platformChannelId)).toEqual(['UCtalent', 'UC81', 'UC80']);
  });
  it('honors the minimum backoff, bounded jitter, approval, topic and healthy lease checks', async () => {
    await clip(1, null, ago(59)); // retry floor
    await clip(2, null, ago(71)); // beyond maximum jitter
    await clip(3, ago(-600), null); // healthy and verified
    await clip(4, ago(-600), null); // healthy time, wrong topic
    await clip(5, null, null);
    await admin`UPDATE clip_channel SET review_status='pending' WHERE id=${id(5)}`;
    await admin`INSERT INTO websub_subscription VALUES('clips','UC3',${youtubeWebsubTopic('UC3')}),('clips','UC4','wrong')`;
    const selected = await candidates();
    expect(selected.map((r) => r.platformChannelId).sort()).toEqual(['UC2', 'UC4']);
  });
});
