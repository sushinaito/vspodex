import { describe, it, expect } from 'vitest';
import {
  isTwitchSchedulePlaceholder,
  parseTwitchDuration,
  parseTwitchLogin,
} from './index';
import { PlatformError } from '../types';

describe('parseTwitchLogin', () => {
  it('accepts a bare login', () => {
    expect(parseTwitchLogin('hinanotachiba7')).toBe('hinanotachiba7');
  });

  it('lowercases the login', () => {
    expect(parseTwitchLogin('HinanoTachiba7')).toBe('hinanotachiba7');
  });

  it('extracts login from twitch.tv URL', () => {
    expect(parseTwitchLogin('https://www.twitch.tv/akarindao')).toBe('akarindao');
  });

  it('handles trailing slash and case in URL', () => {
    expect(parseTwitchLogin('https://Twitch.tv/Akarindao/')).toBe('akarindao');
  });

  it('rejects an empty input', () => {
    expect(() => parseTwitchLogin('')).toThrow(PlatformError);
  });

  it('rejects a non-twitch URL', () => {
    expect(() => parseTwitchLogin('https://example.com/user')).toThrow(PlatformError);
    expect(() => parseTwitchLogin('https://nottwitch.tv/user')).toThrow(PlatformError);
  });
});

describe('parseTwitchDuration', () => {
  it('parses h+m+s', () => {
    expect(parseTwitchDuration('3h45m12s')).toBe(3 * 3600 + 45 * 60 + 12);
  });

  it('parses just minutes', () => {
    expect(parseTwitchDuration('12m')).toBe(720);
  });

  it('parses just seconds', () => {
    expect(parseTwitchDuration('30s')).toBe(30);
  });

  it('returns null for unparseable input', () => {
    expect(parseTwitchDuration('not-a-duration')).toBeNull();
  });
});

describe('isTwitchSchedulePlaceholder', () => {
  it('recognizes only legacy schedule-prefixed ids', () => {
    expect(isTwitchSchedulePlaceholder('schedule:segment-1')).toBe(true);
    expect(isTwitchSchedulePlaceholder('2832875106')).toBe(false);
  });
});

describe('Twitch permanent live destination discovery',()=>{
  it('batches accounts in one streams request without a VOD lookup',async()=>{
    const requests:string[]=[];
    const {TwitchAdapter}=await import('./index');
    const adapter=new TwitchAdapter({clientId:'cid',clientSecret:'secret',fetch:makeFakeFetch({
      streams:[{id:'123',user_id:'99',user_login:'fixture',type:'live',started_at:'2026-09-15T10:00:00Z',title:'Live'}],
      onRequest:url=>requests.push(url),
    })});
    const result=await adapter.fetchLiveByAccounts([{key:'99',handle:'fixture'},{key:'100',handle:'second'}]);
    expect(result[0]?.stream).toMatchObject({platformVideoId:'123',broadcastId:'123',hasArchive:false,status:'live'});
    expect(requests.filter(url=>url.includes('/helix/'))).toHaveLength(1);
    const url=new URL(requests.find(url=>url.includes('/helix/'))!);
    expect(url.searchParams.getAll('user_id')).toEqual(['99','100']);
    expect(requests.some(url=>url.includes('/videos'))).toBe(false);
  });
  it('rejects oversized batches before making any request',async()=>{
    const requests:string[]=[];const {TwitchAdapter}=await import('./index');
    const adapter=new TwitchAdapter({clientId:'cid',clientSecret:'secret',fetch:makeFakeFetch({onRequest:url=>requests.push(url)})});
    await expect(adapter.fetchLiveByAccounts(Array.from({length:101},()=>({key:'99',handle:null})))).rejects.toThrow('100');
    expect(requests).toEqual([]);
  });
  it('preserves exact archive broadcast identity and rejects a different broadcaster',async()=>{
    const {TwitchAdapter}=await import('./index');
    const video={id:'777',stream_id:'123',user_id:'99',created_at:'2026-09-15T10:00:00Z',duration:'1h',title:'Archive'};
    const adapter=new TwitchAdapter({clientId:'cid',clientSecret:'secret',fetch:makeFakeFetch({videos:[video]})});
    expect((await adapter.fetchArchivesByAccount('99'))[0]).toMatchObject({platformVideoId:'777',broadcastId:'123',status:'ended',hasArchive:true});
    await expect(adapter.fetchArchivesByAccount('100')).rejects.toThrow('mismatch');
  });
});

describe('TwitchAdapter — gameNameRaw plumbing', () => {
  it('captures helix/streams game_name on live broadcasts', async () => {
    const fetch = makeFakeFetch({
      streams: [
        {
          id: '12345',
          user_id: '99',
          user_login: 'broadcaster',
          title: 'Apex grind',
          started_at: '2026-05-01T12:00:00Z',
          viewer_count: 1234,
          thumbnail_url: 'https://example.com/thumb-{width}x{height}.jpg',
          game_id: '511224',
          game_name: 'Apex Legends',
        },
      ],
    });

    const { TwitchAdapter } = await import('./index');
    const adapter = new TwitchAdapter({
      clientId: 'cid',
      clientSecret: 'csec',
      fetch,
    });
    const snap = await adapter.fetchChannelSnapshot('99', { lastPolledAt: null });
    const live = snap.streams.find((s) => s.status === 'live');
    expect(live?.gameNameRaw).toBe('Apex Legends');
  });

  it('does not request or ingest helix/schedule upcoming segments', async () => {
    const requestedUrls: string[] = [];
    const fetch = makeFakeFetch({
      schedule: [
        {
          id: 'segA',
          start_time: '2026-05-02T15:00:00Z',
          title: 'Stream tomorrow',
          category: { id: '517069', name: 'Just Chatting' },
        },
      ],
      onRequest: (url) => requestedUrls.push(url),
    });

    const { TwitchAdapter } = await import('./index');
    const adapter = new TwitchAdapter({ clientId: 'cid', clientSecret: 'csec', fetch });
    const snap = await adapter.fetchChannelSnapshot('99', { lastPolledAt: null });
    expect(requestedUrls.some((url) => url.includes('/helix/schedule'))).toBe(false);
    expect(snap.streams.find((s) => s.status === 'scheduled')).toBeUndefined();
  });

  it('returns null gameNameRaw when game_name is absent', async () => {
    const fetch = makeFakeFetch({
      streams: [
        {
          id: '12345',
          user_id: '99',
          user_login: 'broadcaster',
          title: 'no category set',
          started_at: '2026-05-01T12:00:00Z',
          viewer_count: 0,
        },
      ],
    });

    const { TwitchAdapter } = await import('./index');
    const adapter = new TwitchAdapter({ clientId: 'cid', clientSecret: 'csec', fetch });
    const snap = await adapter.fetchChannelSnapshot('99', { lastPolledAt: null });
    expect(snap.streams.find((s) => s.status === 'live')?.gameNameRaw).toBeNull();
  });
});

describe('TwitchAdapter — hasArchive correlation', () => {
  it('flags live broadcast hasArchive=true when helix/videos has a matching archive', async () => {
    const startedAt = '2026-05-01T12:00:00Z';
    const fetch = makeFakeFetch({
      streams: [
        {
          id: '48947953964',
          user_id: '99',
          user_login: 'broadcaster',
          title: 'live with archive',
          started_at: startedAt,
          viewer_count: 100,
        },
      ],
      videos: [
        {
          id: '2336547123',
          user_id: '99',
          title: 'live with archive',
          stream_id: '48947953964',
          // Exact relationship works even when creation is delayed.
          created_at: '2026-05-01T12:10:30Z',
          duration: '0s',
          thumbnail_url: '',
        },
      ],
    });
    const { TwitchAdapter } = await import('./index');
    const adapter = new TwitchAdapter({ clientId: 'cid', clientSecret: 'csec', fetch });
    const snap = await adapter.fetchChannelSnapshot('99', { lastPolledAt: null });
    const live = snap.streams.find((s) => s.status === 'live');
    expect(live?.hasArchive).toBe(true);
    // Persistent VOD-id wins over ephemeral stream-id when correlated.
    expect(live?.platformVideoId).toBe('2336547123');
  });

  it('flags live broadcast hasArchive=false when no archive correlates (channel disabled VOD archiving)', async () => {
    const fetch = makeFakeFetch({
      streams: [
        {
          id: '48947953964',
          user_id: '99',
          user_login: 'broadcaster',
          title: 'live, no archive',
          started_at: '2026-05-01T12:00:00Z',
          viewer_count: 100,
        },
      ],
      videos: [], // archiving disabled — empty list
    });
    const { TwitchAdapter } = await import('./index');
    const adapter = new TwitchAdapter({ clientId: 'cid', clientSecret: 'csec', fetch });
    const snap = await adapter.fetchChannelSnapshot('99', { lastPolledAt: null });
    const live = snap.streams.find((s) => s.status === 'live');
    expect(live?.hasArchive).toBe(false);
    // Stream-id used as the platformVideoId since no VOD-id was available.
    expect(live?.platformVideoId).toBe('48947953964');
  });

  it('does not attach a different broadcast with the same timestamp or title', async () => {
    const urls: string[] = [];
    const fetch = makeFakeFetch({
      streams: [{ id: 'broadcast', user_id: '99', user_login: 'broadcaster',
        title: 'LoL', started_at: '2026-05-01T12:00:00Z' }],
      videos: [{ id: 'old-vod', stream_id: 'other-broadcast', user_id: '99',
        title: 'LoL', created_at: '2026-05-01T12:00:00Z', duration: '1h' }],
      onRequest: (url) => urls.push(url),
    });
    const { TwitchAdapter } = await import('./index');
    const adapter = new TwitchAdapter({ clientId: 'cid', clientSecret: 'csec', fetch });
    const snap = await adapter.fetchChannelSnapshot('99', { lastPolledAt: null });
    expect(snap.streams.find((s) => s.status === 'live')).toMatchObject({
      platformVideoId: 'broadcast', hasArchive: false,
    });
    expect(snap.channel.handle).toBe('broadcaster');
    expect(urls.filter((url) => url.includes('/helix/'))).toHaveLength(3);
  });

  it('marks past VOD entries hasArchive=true', async () => {
    const fetch = makeFakeFetch({
      videos: [
        {
          id: '2336547123',
          user_id: '99',
          title: 'past stream',
          created_at: '2026-04-30T10:00:00Z',
          duration: '1h',
          thumbnail_url: '',
        },
      ],
    });
    const { TwitchAdapter } = await import('./index');
    const adapter = new TwitchAdapter({ clientId: 'cid', clientSecret: 'csec', fetch });
    const snap = await adapter.fetchChannelSnapshot('99', { lastPolledAt: null });
    const ended = snap.streams.find((s) => s.status === 'ended');
    expect(ended?.hasArchive).toBe(true);
  });

});

describe('TwitchAdapter — fetchArchiveVideoIds', () => {
  it('paginates helix/videos via the cursor and returns every retained VOD id', async () => {
    let firstPageServed = false;
    const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://id.twitch.tv/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/helix/videos')) {
        if (!firstPageServed) {
          firstPageServed = true;
          return new Response(
            JSON.stringify({
              data: [{ id: 'v1' }, { id: 'v2' }],
              pagination: { cursor: 'CURSOR_AFTER_PAGE_1' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ data: [{ id: 'v3' }], pagination: {} }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 500 });
    }) as unknown as typeof fetch;
    const { TwitchAdapter } = await import('./index');
    const adapter = new TwitchAdapter({ clientId: 'cid', clientSecret: 'csec', fetch: fakeFetch });
    const ids = await adapter.fetchArchiveVideoIds('99');
    expect(ids).toEqual(['v1', 'v2', 'v3']);
  });
});

interface FakeFetchOpts {
  streams?: Array<Record<string, unknown>>;
  schedule?: Array<Record<string, unknown>>;
  videos?: Array<Record<string, unknown>>;
  onRequest?: (url: string) => void;
}

/** Minimal Twitch API stub covering /oauth2/token, /helix/users, /helix/streams,
 *  /helix/schedule, /helix/videos. Each endpoint returns the configured fixture
 *  or an empty list. */
function makeFakeFetch(opts: FakeFetchOpts): typeof fetch {
  const respond = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    opts.onRequest?.(url);
    if (url.startsWith('https://id.twitch.tv/oauth2/token')) {
      return respond({ access_token: 'tok', expires_in: 3600 });
    }
    if (url.includes('/helix/users')) {
      return respond({
        data: [
          {
            id: '99',
            login: 'broadcaster',
            display_name: 'Broadcaster',
            description: '',
            profile_image_url: '',
            offline_image_url: '',
          },
        ],
      });
    }
    if (url.includes('/helix/streams')) {
      return respond({ data: opts.streams ?? [] });
    }
    if (url.includes('/helix/schedule')) {
      return respond({ data: { segments: opts.schedule ?? [] } });
    }
    if (url.includes('/helix/videos')) {
      return respond({ data: opts.videos ?? [] });
    }
    return respond({ error: 'unhandled url' }, 500);
  }) as unknown as typeof fetch;
}
