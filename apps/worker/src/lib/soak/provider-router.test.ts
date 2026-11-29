/**
 * Staging soak safeguards (plan section 6C). Only the exact staging D1 URL
 * and the free RSS feed reach the network; YouTube Data API calls are answered
 * by a local mirror of stored staging rows; everything else is refused and
 * counted. The command refuses a non-staging D1 URL and any real provider
 * credential, webhook or error-reporting DSN before anything is constructed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { YouTubeAdapter } from '@tsukimi/platform';
import {
  assertSoakEnvironment, createProviderRouter, createYouTubeMirror,
  SOAK_D1_URL, SOAK_YOUTUBE_KEY, type MirrorSource, type MirrorStream,
} from './provider-router';

const UC1 = 'UC' + '1'.repeat(22), UC2 = 'UC' + '2'.repeat(22);
const iso = (value: string) => new Date(value.replace(/(\.\d{3})\d*Z$/, '$1Z'));
const source: MirrorSource = {
  channels: [
    { platformChannelId: UC1, title: 'Talent One', description: 'about one', avatarUrl: 'https://yt3.ggpht.com/one=s800', bannerUrl: 'https://yt3.ggpht.com/banner-one' },
    { platformChannelId: UC2, title: 'Talent Two', description: null, avatarUrl: null, bannerUrl: null },
  ],
  streams: [
    { platformChannelId: UC1, platformVideoId: 'ended000001', title: 'Older', description: null, status: 'ended',
      scheduledStartAt: '2026-10-01T10:00:00.000000Z', actualStartAt: '2026-10-01T10:02:00.000000Z', actualEndAt: '2026-10-01T12:00:00.000000Z', concurrentViewers: null, thumbnailUrl: 'https://i.ytimg.com/vi/ended000001/hqdefault.jpg' },
    { platformChannelId: UC1, platformVideoId: 'live0000001', title: '配信中', description: '説明', status: 'live',
      scheduledStartAt: '2026-10-03T09:00:00.000000Z', actualStartAt: '2026-10-03T09:01:30.123000Z', actualEndAt: null, concurrentViewers: 1234, thumbnailUrl: 'https://i.ytimg.com/vi/live0000001/hqdefault_live.jpg' },
    { platformChannelId: UC1, platformVideoId: 'sched000001', title: 'Later', description: 'soon', status: 'scheduled',
      scheduledStartAt: '2026-10-04T12:00:00.000000Z', actualStartAt: null, actualEndAt: null, concurrentViewers: null, thumbnailUrl: null },
    { platformChannelId: UC1, platformVideoId: 'ended000002', title: 'Newer', description: 'd', status: 'ended',
      scheduledStartAt: null, actualStartAt: '2026-10-02T10:00:00.000000Z', actualEndAt: '2026-10-02T11:00:00.000000Z', concurrentViewers: null, thumbnailUrl: null },
  ],
  // Every stored live or scheduled stream, answered by id: past the per-link cap, and with no owner when its channel has no YouTube link.
  unended: [
    { platformChannelId: UC1, platformVideoId: 'sched000099', title: 'Overdue', description: null, status: 'scheduled',
      scheduledStartAt: '2026-10-02T00:00:00.000000Z', actualStartAt: null, actualEndAt: null, concurrentViewers: null, thumbnailUrl: null },
    { platformChannelId: null, platformVideoId: 'unlinked001', title: 'No link', description: 'x', status: 'scheduled',
      scheduledStartAt: '2026-10-02T01:00:00.000000Z', actualStartAt: null, actualEndAt: null, concurrentViewers: null, thumbnailUrl: null },
  ],
};
const network = () => vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => new Response('network'));
afterEach(() => { vi.unstubAllEnvs(); });

describe('d1-soak provider router', () => {
  it('lets only the exact staging D1 URL and RSS reach the network; Google goes to the mirror; the rest is refused and counted', async () => {
    const net = network();
    const router = createProviderRouter({ network: net });
    router.setMirror(source);
    expect(await (await router.fetch(SOAK_D1_URL, { method: 'POST', body: '{}' })).text()).toBe('network');
    expect(await (await router.fetch(new URL('https://www.youtube.com/feeds/videos.xml?channel_id=' + UC1))).text()).toBe('network');
    expect(net).toHaveBeenCalledTimes(2);
    const mirrored = await router.fetch('https://www.googleapis.com/youtube/v3/videos?id=live0000001&part=snippet&key=' + SOAK_YOUTUBE_KEY);
    expect(mirrored.status).toBe(200);
    expect(net).toHaveBeenCalledTimes(2);
    const refused = [
      'https://www.vspodex.app/api/internal/d1', SOAK_D1_URL + '?x=1', 'http://staging.vspodex.app/api/internal/d1',
      'https://staging.vspodex.app/api/internal/d1/', 'https://staging.vspodex.app/api/revalidate', 'https://staging.vspodex.app:8443/api/internal/d1',
      'https://id.twitch.tv/oauth2/token', 'https://api.twitch.tv/helix/streams', 'https://discord.com/api/webhooks/1/abc',
      'https://generativelanguage.googleapis.com/v1beta/models', 'https://pubsubhubbub.appspot.com/subscribe',
      'http://www.youtube.com/feeds/videos.xml', 'https://www.youtube.com/feeds/videos.xml.example.com/', 'https://www.youtube.com/watch?v=x',
      'https://www.googleapis.com/oauth2/v4/token', 'https://user:pw@www.youtube.com/feeds/videos.xml',
    ];
    for (const url of refused) await expect(router.fetch(url), url).rejects.toThrow(/refused/);
    await expect(router.fetch(new Request('https://api.twitch.tv/helix/users'))).rejects.toThrow(/refused/);
    expect(net).toHaveBeenCalledTimes(2);
    expect(router.counts()).toEqual({
      d1: 1, rss: 1, mirror: { 'videos.list': 1 },
      refused: { 'www.vspodex.app': 1, 'staging.vspodex.app': 5, 'id.twitch.tv': 1, 'api.twitch.tv': 2, 'discord.com': 1,
        'generativelanguage.googleapis.com': 1, 'pubsubhubbub.appspot.com': 1, 'www.youtube.com': 4, 'www.googleapis.com': 1 },
    });
    expect(Object.values(router.counts().refused).reduce((a, b) => a + b, 0)).toBe(refused.length + 1);
  });

  it('never lets the network follow a redirect: a 3xx from D1 or RSS fails instead of reaching an unrouted host', async () => {
    // fetch follows redirects inside itself, past this router; the effective request must refuse them.
    const seen: RequestInit['redirect'][] = [];
    const router = createProviderRouter({ network: async (input, init) => { seen.push(new Request(input, init).redirect); return new Response('network'); } });
    const rss = 'https://www.youtube.com/feeds/videos.xml?channel_id=' + UC1;
    await router.fetch(SOAK_D1_URL, { method: 'POST', body: '{}' });
    await router.fetch(SOAK_D1_URL, { method: 'POST', body: '{}', redirect: 'follow' });
    await router.fetch(rss);
    await router.fetch(rss, { redirect: 'follow' });
    await router.fetch(rss, { redirect: 'manual' });
    await router.fetch(new URL(rss), { headers: { accept: 'application/xml' } });
    await router.fetch(new Request(rss, { redirect: 'follow' }));
    await router.fetch(new Request(rss, { redirect: 'manual' }), { headers: { accept: 'application/xml' } });
    await router.fetch(new Request(SOAK_D1_URL, { method: 'POST', body: '{}', redirect: 'follow' }));
    expect(seen).toEqual(Array(9).fill('error'));
    expect(router.counts()).toMatchObject({ d1: 3, rss: 6, refused: {} });
  });

  it('refuses Google requests until the mirror is loaded', async () => {
    const router = createProviderRouter({ network: network() });
    await expect(router.fetch('https://www.googleapis.com/youtube/v3/videos?id=x&key=k')).rejects.toThrow(/mirror/);
    expect(router.counts().refused['www.googleapis.com']).toBe(1);
  });

  it('mirror output parsed by the real adapter reproduces stored status and times, and ends nothing', async () => {
    const router = createProviderRouter({ network: network() });
    router.setMirror(source);
    const adapter = new YouTubeAdapter({ apiKeys: [SOAK_YOUTUBE_KEY], fetch: router.fetch, requireAdmission: false });
    const snapshot = await adapter.fetchChannelSnapshot(UC1, { lastPolledAt: null });
    expect(snapshot.channel).toEqual({ displayName: 'Talent One', avatarUrl: 'https://yt3.ggpht.com/one=s800', bannerUrl: 'https://yt3.ggpht.com/banner-one', description: 'about one' });
    const byId = new Map(snapshot.streams.map(s => [s.platformVideoId, s]));
    expect([...byId.keys()]).toEqual(['live0000001', 'sched000001', 'ended000002', 'ended000001']);
    for (const stored of source.streams) {
      const parsed = byId.get(stored.platformVideoId)!;
      expect(parsed).toMatchObject({
        status: stored.status, title: stored.title, description: stored.description,
        scheduledStartAt: stored.scheduledStartAt ? iso(stored.scheduledStartAt) : null,
        actualStartAt: stored.actualStartAt ? iso(stored.actualStartAt) : null,
        actualEndAt: stored.actualEndAt ? iso(stored.actualEndAt) : null,
        concurrentViewers: stored.concurrentViewers, thumbnailUrl: stored.thumbnailUrl,
      });
    }
    const uploads = await adapter.fetchUploadStreams(UC1, { lastPolledAt: null });
    expect(uploads.streams).toEqual(snapshot.streams);
    expect(await adapter.fetchStreamsByVideoIds(['live0000001'], { expectedChannelId: UC1, requirePublicEmbedding: true }))
      .toEqual([byId.get('live0000001')]);
    // A link with no stored streams has an empty uploads playlist, not an error.
    expect((await adapter.fetchChannelSnapshot(UC2, { lastPolledAt: null })).streams).toEqual([]);
    // Unknown channels and playlists fail as they would at YouTube, so no empty snapshot can end a stream.
    await expect(adapter.fetchChannelSnapshot('UC' + '9'.repeat(22), { lastPolledAt: null })).rejects.toMatchObject({ code: 'not_found' });
    await expect(adapter.fetchUploadStreams('UC' + '9'.repeat(22), { lastPolledAt: null })).rejects.toMatchObject({ code: 'not_found' });
    // An id the mirror does not hold (a clip upload or a clip source) comes back
    // absent, as YouTube answers a deleted or private video: no title, duration
    // or owner is ever made up for it.
    const details = await adapter.fetchVideosByIds(['clipsrc0001', 'live0000001']);
    expect([...details.keys()]).toEqual(['live0000001']);
    expect(details.get('live0000001')).toMatchObject({ channelId: UC1, isLivestream: true });
    expect(router.counts().mirror).toEqual({ 'channels.list': 2 + 1, 'playlistItems.list': 3 + 1, 'videos.list': 4 });
  });

  it('answers every stored live or scheduled stream by id, past the per-link cap and without a link, and nothing else', async () => {
    const router = createProviderRouter({ network: network() });
    router.setMirror(source);
    const adapter = new YouTubeAdapter({ apiKeys: [SOAK_YOUTUBE_KEY], fetch: router.fetch, requireAdmission: false });
    const found = await adapter.fetchStreamsByVideoIds(['sched000099', 'unlinked001', 'gone0000001']);
    expect(found.map(s => [s.platformVideoId, s.status, s.scheduledStartAt, s.title])).toEqual([
      ['sched000099', 'scheduled', iso('2026-10-02T00:00:00.000000Z'), 'Overdue'],
      ['unlinked001', 'scheduled', iso('2026-10-02T01:00:00.000000Z'), 'No link']]);
    // The owner is the stored link; a channel with no YouTube link gets none, never an invented one.
    const raw = await (await router.fetch('https://www.googleapis.com/youtube/v3/videos?id=sched000099,unlinked001,live0000001&part=snippet')).json() as {
      items: Array<{ id: string; snippet: { channelId?: string } }> };
    expect(raw.items.map(i => [i.id, i.snippet.channelId])).toEqual([['sched000099', UC1], ['unlinked001', undefined], ['live0000001', UC1]]);
    // The uploads playlist stays the capped per-link list.
    expect((await adapter.fetchUploadStreams(UC1, { lastPolledAt: null })).streams.map(s => s.platformVideoId))
      .toEqual(['live0000001', 'sched000001', 'ended000002', 'ended000001']);
  });

  it('caps a playlist page at maxResults with live and scheduled first, then the newest ended', () => {
    const ended: MirrorStream[] = Array.from({ length: 14 }, (_, n) => ({
      ...source.streams[0]!, platformVideoId: 'ended' + String(n).padStart(6, '0'), actualEndAt: `2026-09-${String(10 + n).padStart(2, '0')}T00:00:00.000000Z` }));
    const many: MirrorSource = { channels: source.channels.slice(0, 1), streams: [...ended, source.streams[1]!], unended: [] };
    const mirror = createYouTubeMirror(many);
    const body = async (url: string) => (await mirror.respond(new URL(url))).json() as Promise<{ items: Array<{ contentDetails: { videoId: string } }> }>;
    return body('https://www.googleapis.com/youtube/v3/playlistItems?playlistId=UU' + UC1.slice(2) + '&maxResults=10').then(page => {
      expect(page.items.map(i => i.contentDetails.videoId)).toEqual(['live0000001', ...Array.from({ length: 9 }, (_, n) => 'ended' + String(13 - n).padStart(6, '0'))]);
    });
  });

  it('answers only stored provider times: an ended row with an end and no start stays ended with no start; an ended row with no end is refused', async () => {
    const noStart: MirrorStream = { ...source.streams[0]!, platformVideoId: 'nostart0001', actualStartAt: null };
    const router = createProviderRouter({ network: network() });
    router.setMirror({ ...source, streams: [...source.streams, noStart] });
    const raw = await (await router.fetch('https://www.googleapis.com/youtube/v3/videos?id=nostart0001&part=liveStreamingDetails')).json() as {
      items: Array<{ liveStreamingDetails: Record<string, string> }> };
    expect(raw.items.map(i => i.liveStreamingDetails)).toEqual([{ scheduledStartTime: '2026-10-01T10:00:00.000Z', actualEndTime: '2026-10-01T12:00:00.000Z' }]);
    const adapter = new YouTubeAdapter({ apiKeys: [SOAK_YOUTUBE_KEY], fetch: router.fetch, requireAdmission: false });
    expect(await adapter.fetchStreamsByVideoIds(['nostart0001'])).toMatchObject([
      { platformVideoId: 'nostart0001', status: 'ended', actualStartAt: null, actualEndAt: iso('2026-10-01T12:00:00.000000Z') }]);
    // The adapter would read these as live, scheduled or no broadcast, so no ended row without an end enters the mirror.
    for (const missing of [{ actualEndAt: null }, { actualStartAt: null, actualEndAt: null }, { scheduledStartAt: null, actualStartAt: null, actualEndAt: null }]) {
      expect(() => createYouTubeMirror({ ...source, streams: [{ ...source.streams[0]!, ...missing }] })).toThrow(/no end/);
    }
  });

  it('refuses a mirror row with an unknown status, or a by-id row that is neither live nor scheduled', () => {
    expect(() => createYouTubeMirror({ ...source, streams: [{ ...source.streams[0]!, status: 'hidden' as never }] })).toThrow(/status/);
    expect(() => createYouTubeMirror({ ...source, unended: [{ ...source.unended[0]!, status: 'ended' as never }] })).toThrow(/status/);
  });
});

describe('d1-soak environment', () => {
  const clean = { WORKER_DATABASE_BACKEND: 'd1', D1_WORKER_URL: SOAK_D1_URL, D1_WORKER_NAMESPACE: 'vspodex-staging-app-v1',
    D1_WORKER_SECRET: 'a'.repeat(64), D1_IMPORT_SNAPSHOT_ID: 'staging-1', PATH: '/usr/bin', YOUTUBE_DAILY_QUOTA_LIMIT: '60000' };

  it('accepts only the D1 backend at the exact staging URL', () => {
    expect(() => assertSoakEnvironment(clean)).not.toThrow();
    for (const env of [{ ...clean, WORKER_DATABASE_BACKEND: undefined }, { ...clean, WORKER_DATABASE_BACKEND: 'postgres' },
      { ...clean, D1_WORKER_URL: 'https://www.vspodex.app/api/internal/d1' }, { ...clean, D1_WORKER_URL: SOAK_D1_URL + '/' },
      { ...clean, D1_WORKER_URL: 'https://staging.vspodex.app/api/internal/d1?x' }, { ...clean, D1_WORKER_URL: undefined }]) {
      expect(() => assertSoakEnvironment(env)).toThrow(/staging D1/);
    }
  });

  it('refuses any real provider secret, webhook, PostgreSQL URL or error-reporting DSN and names only the variable', () => {
    const names = ['YOUTUBE_API_KEY', 'YOUTUBE_API_KEYS', 'TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET', 'DISCORD_WEBHOOK_URL',
      'DISCORD_WEBHOOK_URL_LIVE', 'DISCORD_WEBHOOK_URL_SCHEDULED', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'CURSOR_REVIEW_TOKEN',
      'SCHEDULED_REVIEW_TOKEN', 'GROK_CORRECTIONS_TOKEN', 'GROK_CORRECTIONS_DATABASE_URL', 'WEBSUB_SECRET', 'INTERNAL_API_SECRET',
      'DATABASE_URL', 'SENTRY_DSN', 'SUPABASE_AUTH_ADMIN_KEY', 'SOME_VENDOR_API_KEY', 'OTHER_SERVICE_TOKEN', 'D1_AUTH_SYNC_SOURCE_URL'];
    for (const name of names) {
      let message = '';
      try { assertSoakEnvironment({ ...clean, [name]: 'real-value-' + name }); } catch (error) { message = (error as Error).message; }
      expect(message, name).toMatch(new RegExp('refuses.*' + name));
      expect(message).not.toContain('real-value');
    }
    // Set but empty is unset.
    expect(() => assertSoakEnvironment({ ...clean, YOUTUBE_API_KEYS: '', SENTRY_DSN: '' })).not.toThrow();
  });
});
