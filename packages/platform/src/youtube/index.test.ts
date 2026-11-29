import { describe, it, expect, vi } from 'vitest';
import { isYouTubeMembersPageToken, parseChannelInput, parseIsoDuration, parsePlaylistInput, YouTubeAdapter, youtubeMembersPlaylistId } from './index';
import { PlatformError } from '../types';
import type { YouTubeAdmissionRequest } from './admission';

describe('parseChannelInput (YouTube)', () => {
  it('accepts a bare channel ID', () => {
    expect(parseChannelInput('UCMp55EbT_ZlqiMS3lCj01BQ')).toEqual({
      kind: 'id',
      value: 'UCMp55EbT_ZlqiMS3lCj01BQ',
    });
  });

  it('accepts a bare @handle', () => {
    expect(parseChannelInput('@kaminariqpi')).toEqual({ kind: 'handle', value: 'kaminariqpi' });
  });

  it('accepts a /channel/UC... URL', () => {
    expect(parseChannelInput('https://www.youtube.com/channel/UCMp55EbT_ZlqiMS3lCj01BQ')).toEqual({
      kind: 'id',
      value: 'UCMp55EbT_ZlqiMS3lCj01BQ',
    });
  });

  it('accepts a /@handle URL', () => {
    expect(parseChannelInput('https://www.youtube.com/@kaminariqpi')).toEqual({
      kind: 'handle',
      value: 'kaminariqpi',
    });
  });

  it('accepts a /@handle URL with trailing slash', () => {
    expect(parseChannelInput('https://www.youtube.com/@kaminariqpi/')).toEqual({
      kind: 'handle',
      value: 'kaminariqpi',
    });
  });

  it('accepts a legacy /c/<name> URL as username', () => {
    expect(parseChannelInput('https://www.youtube.com/c/SomeName')).toEqual({
      kind: 'username',
      value: 'SomeName',
    });
  });

  it('accepts a legacy /user/<name> URL as username', () => {
    expect(parseChannelInput('https://www.youtube.com/user/legacy_user')).toEqual({
      kind: 'username',
      value: 'legacy_user',
    });
  });

  it('falls back to handle for a bare username', () => {
    expect(parseChannelInput('kaminariqpi')).toEqual({ kind: 'handle', value: 'kaminariqpi' });
  });

  it('rejects a clearly invalid input', () => {
    expect(() => parseChannelInput('//')).toThrow(PlatformError);
    expect(() => parseChannelInput('https://example.org/@kaminariqpi')).toThrow(PlatformError);
  });

  it('strips surrounding whitespace', () => {
    expect(parseChannelInput('  @kaminariqpi  ')).toEqual({ kind: 'handle', value: 'kaminariqpi' });
  });
});

describe('parsePlaylistInput (YouTube)', () => {
  it('accepts a bare playlist ID', () => {
    expect(parsePlaylistInput('PL1234567890abcdef')).toBe('PL1234567890abcdef');
  });

  it('accepts a playlist URL', () => {
    expect(parsePlaylistInput('https://www.youtube.com/playlist?list=PL1234567890abcdef')).toBe('PL1234567890abcdef');
  });

  it('accepts a watch URL with list param', () => {
    expect(parsePlaylistInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1234567890abcdef')).toBe('PL1234567890abcdef');
  });

  it('accepts YouTube short links but rejects playlist parameters on unrelated hosts', () => {
    const id = 'PL1234567890abcdef';
    expect(parsePlaylistInput('https://youtu.be/example?list=' + id)).toBe(id);
    expect(() => parsePlaylistInput('https://notyoutube.com/playlist?list=' + id)).toThrow(PlatformError);
  });

  it('rejects a URL without list param', () => {
    expect(() => parsePlaylistInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toThrow(PlatformError);
  });
});

describe('fetchChannelArchive (YouTube)', () => {
  /**
   * Fakes the four endpoints touched by the archive walk:
   *   GET /channels    → returns one channel with an uploads playlist ID
   *   GET /playlistItems → paginated; respects pageToken
   *   GET /videos      → returns liveStreamingDetails for each requested ID
   *
   * `videoCount` controls how many entries the playlist yields total. Each
   * even-indexed entry is given an `actualEndTime` so it surfaces as `ended`,
   * odd-indexed entries are pure VODs (no liveStreamingDetails) which the
   * adapter must filter out.
   */
  function makeFakeFetch(videoCount: number) {
    const calls: { op: string; pageToken?: string | null; ids?: string }[] = [];
    const fakeFetch: typeof fetch = async (input: any) => {
      const u = new URL(typeof input === 'string' ? input : input.url);
      if (u.pathname.endsWith('/channels')) {
        calls.push({ op: 'channels.list' });
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'UCxxxxxxxxxxxxxxxxxxxxxx',
                snippet: { title: 'Fake Channel', thumbnails: {} },
                contentDetails: { relatedPlaylists: { uploads: 'UUxxxxxxxxxxxxxxxxxxxxxx' } },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.pathname.endsWith('/playlistItems')) {
        const pageToken = u.searchParams.get('pageToken');
        const start = pageToken ? parseInt(pageToken, 10) : 0;
        const end = Math.min(start + 50, videoCount);
        const items = [];
        for (let i = start; i < end; i++) {
          items.push({ contentDetails: { videoId: `vid_${i}` } });
        }
        const nextPageToken = end < videoCount ? String(end) : undefined;
        calls.push({ op: 'playlistItems.list', pageToken });
        return new Response(JSON.stringify({ items, nextPageToken }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.pathname.endsWith('/videos')) {
        const ids = (u.searchParams.get('id') ?? '').split(',');
        calls.push({ op: 'videos.list', ids: ids.join(',') });
        const items = ids.map((id) => {
          const idx = parseInt(id.replace('vid_', ''), 10);
          const liveStreamingDetails =
            idx % 2 === 0
              ? { actualStartTime: '2024-01-01T00:00:00Z', actualEndTime: '2024-01-01T01:00:00Z' }
              : undefined; // odd → pure VOD, should be filtered out
          return {
            id,
            snippet: { title: `Video ${idx}`, thumbnails: {} },
            ...(liveStreamingDetails ? { liveStreamingDetails } : {}),
          };
        });
        return new Response(JSON.stringify({ items }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected URL: ${u.toString()}`);
    };
    return { fakeFetch, calls };
  }

  it('paginates the uploads playlist and batches videos.list calls', async () => {
    const { fakeFetch, calls } = makeFakeFetch(120); // 3 playlist pages
    const adapter = new YouTubeAdapter({ apiKeys: ['k1'], fetch: fakeFetch });
    const snap = await adapter.fetchChannelArchive('UCxxxxxxxxxxxxxxxxxxxxxx');

    // 1 channels.list + 3 playlistItems.list (50,50,20) + 3 videos.list batches.
    expect(calls.filter((c) => c.op === 'channels.list')).toHaveLength(1);
    expect(calls.filter((c) => c.op === 'playlistItems.list')).toHaveLength(3);
    expect(calls.filter((c) => c.op === 'videos.list')).toHaveLength(3);

    // Of the 120 IDs, exactly half (even-indexed) carry liveStreamingDetails
    // and survive mapVideo's VOD filter.
    expect(snap.streams).toHaveLength(60);
    expect(snap.streams.every((s) => s.status === 'ended')).toBe(true);
  });

  it('drops broadcasts with liveStreamingDetails but no times (zombies)', async () => {
    // Mirror makeFakeFetch but inject one extra video that has
    // liveStreamingDetails with NO times (the canceled-broadcast case that
    // was producing year-0 rows in the archive UI before the fix).
    const fakeFetch: typeof fetch = async (input: any) => {
      const u = new URL(typeof input === 'string' ? input : input.url);
      if (u.pathname.endsWith('/channels')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'UCxxxxxxxxxxxxxxxxxxxxxx',
                snippet: { title: 'Fake', thumbnails: {} },
                contentDetails: { relatedPlaylists: { uploads: 'UUxxxxxxxxxxxxxxxxxxxxxx' } },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.pathname.endsWith('/playlistItems')) {
        return new Response(
          JSON.stringify({
            items: [
              { contentDetails: { videoId: 'good' } },
              { contentDetails: { videoId: 'zombie' } },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.pathname.endsWith('/videos')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'good',
                snippet: { title: 'Real broadcast', thumbnails: {} },
                liveStreamingDetails: {
                  actualStartTime: '2024-01-01T00:00:00Z',
                  actualEndTime: '2024-01-01T01:00:00Z',
                },
              },
              {
                id: 'zombie',
                snippet: { title: 'Canceled broadcast', thumbnails: {} },
                liveStreamingDetails: {}, // present but no times
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected URL: ${u.toString()}`);
    };
    const adapter = new YouTubeAdapter({ apiKeys: ['k1'], fetch: fakeFetch });
    const snap = await adapter.fetchChannelArchive('UCxxxxxxxxxxxxxxxxxxxxxx');
    // Only the real broadcast survives; the zombie with no timestamps drops.
    expect(snap.streams.map((s) => s.platformVideoId)).toEqual(['good']);
  });

  it('respects the maxVideos cap', async () => {
    const { fakeFetch, calls } = makeFakeFetch(500);
    const adapter = new YouTubeAdapter({ apiKeys: ['k1'], fetch: fakeFetch });
    const snap = await adapter.fetchChannelArchive('UCxxxxxxxxxxxxxxxxxxxxxx', {
      maxVideos: 30,
    });

    // Only 1 playlistItems page (the loop checks the cap before each page,
    // grabs up to 50 items per page but stops collecting at 30). Then 1
    // videos.list batch for the 30 IDs.
    expect(calls.filter((c) => c.op === 'playlistItems.list')).toHaveLength(1);
    expect(calls.filter((c) => c.op === 'videos.list')).toHaveLength(1);
    // 30 IDs requested → 15 are even-indexed livestream archives.
    expect(snap.streams).toHaveLength(15);
  });
});

describe('fetchChannelPlaylists (YouTube)', () => {
  /**
   * Fakes the /playlists endpoint and paginates exactly the same way the real
   * Data API does: nextPageToken until we run out, snippet+contentDetails on
   * every item.
   */
  function makeFakePlaylistsFetch(totalPlaylists: number) {
    const calls: { op: string; pageToken?: string | null }[] = [];
    const fakeFetch: typeof fetch = async (input: any) => {
      const u = new URL(typeof input === 'string' ? input : input.url);
      if (u.pathname.endsWith('/playlists')) {
        const pageToken = u.searchParams.get('pageToken');
        const start = pageToken ? parseInt(pageToken, 10) : 0;
        const end = Math.min(start + 50, totalPlaylists);
        const items = [];
        for (let i = start; i < end; i++) {
          items.push({
            id: `PL_${i}`,
            snippet: {
              title: `Playlist ${i}`,
              description: i === 0 ? 'cover collection' : undefined,
              thumbnails: { high: { url: `https://thumb/${i}.jpg` } },
            },
            contentDetails: { itemCount: 10 + i },
          });
        }
        const nextPageToken = end < totalPlaylists ? String(end) : undefined;
        calls.push({ op: 'playlists.list', pageToken });
        return new Response(JSON.stringify({ items, nextPageToken }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected URL: ${u.toString()}`);
    };
    return { fakeFetch, calls };
  }

  it('returns playlists with title, description, thumbnail, and item count', async () => {
    const { fakeFetch } = makeFakePlaylistsFetch(3);
    const adapter = new YouTubeAdapter({ apiKeys: ['k1'], fetch: fakeFetch });
    const playlists = await adapter.fetchChannelPlaylists('UCxxxxxxxxxxxxxxxxxxxxxx');

    expect(playlists).toHaveLength(3);
    expect(playlists[0]).toEqual({
      playlistId: 'PL_0',
      title: 'Playlist 0',
      description: 'cover collection',
      thumbnailUrl: 'https://thumb/0.jpg',
      itemCount: 10,
    });
    // Items without a description should map to null, not undefined.
    expect(playlists[1]?.description).toBeNull();
  });

  it('paginates when channels have more than 50 playlists', async () => {
    const { fakeFetch, calls } = makeFakePlaylistsFetch(120);
    const adapter = new YouTubeAdapter({ apiKeys: ['k1'], fetch: fakeFetch });
    const playlists = await adapter.fetchChannelPlaylists('UCxxxxxxxxxxxxxxxxxxxxxx');

    // 50 + 50 + 20 = 3 pages.
    expect(calls.filter((c) => c.op === 'playlists.list')).toHaveLength(3);
    expect(playlists).toHaveLength(120);
    expect(playlists.at(-1)?.playlistId).toBe('PL_119');
  });

  it('rejects an incomplete listing so callers cannot hide omitted playlists', async () => {
    const fakeFetch: typeof fetch = async (input: any) => {
      const u = new URL(typeof input === 'string' ? input : input.url);
      if (u.pathname.endsWith('/playlists')) {
        return new Response(
          JSON.stringify({
            items: [
              { id: 'PL_a', snippet: { title: 'Good' } },
              { id: 'PL_b' }, // missing snippet/title
              { snippet: { title: 'No ID' } }, // missing id
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected URL: ${u.toString()}`);
    };
    const adapter = new YouTubeAdapter({ apiKeys: ['k1'], fetch: fakeFetch });
    await expect(adapter.fetchChannelPlaylists('UCxxxxxxxxxxxxxxxxxxxxxx')).rejects.toThrow('incomplete channel playlist listing');
  });

  // The loop's only exit used to be YouTube declining to send a nextPageToken.
  // A token that points back at itself therefore spun forever at full request
  // rate, spending a quota unit per iteration and logging nothing.
  it('throws instead of spinning when pagination cycles', async () => {
    let pages = 0;
    const fakeFetch: typeof fetch = async () => {
      pages += 1;
      return new Response(
        JSON.stringify({
          items: [{ id: `PL_${pages}`, snippet: { title: `P${pages}` } }],
          nextPageToken: 'STUCK',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const adapter = new YouTubeAdapter({ apiKeys: ['k1'], fetch: fakeFetch });
    await expect(
      adapter.fetchChannelPlaylists('UCxxxxxxxxxxxxxxxxxxxxxx'),
    ).rejects.toThrow(/cycling/);
    // First page hands out STUCK, second page repeats it and trips the guard.
    expect(pages).toBe(2);
  });

  it('caps the page walk even when every token is distinct', async () => {
    let pages = 0;
    const fakeFetch: typeof fetch = async () => {
      pages += 1;
      return new Response(
        JSON.stringify({
          items: [{ id: `PL_${pages}`, snippet: { title: `P${pages}` } }],
          nextPageToken: `tok_${pages}`,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const adapter = new YouTubeAdapter({ apiKeys: ['k1'], fetch: fakeFetch });
    await expect(
      adapter.fetchChannelPlaylists('UCxxxxxxxxxxxxxxxxxxxxxx'),
    ).rejects.toThrow(/exceeded 20 pages/);
    expect(pages).toBe(20);
  });
});

describe('PlatformError codes (YouTube)', () => {
  function respondWith(status: number, reason: string): typeof fetch {
    return async () =>
      new Response(JSON.stringify({ error: { errors: [{ reason }] } }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
  }

  // A malformed stored id 400s forever. Without a code, callers rethrew it and
  // abandoned the rest of their batch instead of retiring the one bad row.
  it('codes a 400 as bad_request so callers can retire the input', async () => {
    const adapter = new YouTubeAdapter({
      apiKeys: ['k1'],
      fetch: respondWith(400, 'badRequest'),
    });
    await expect(adapter.fetchPlaylist('PLaKkH716Qz40')).rejects.toMatchObject({
      name: 'PlatformError',
      code: 'bad_request',
    });
  });

  it('still separates quota exhaustion from plain rate limiting', async () => {
    const exhausted = new YouTubeAdapter({
      apiKeys: ['k1'],
      fetch: respondWith(403, 'quotaExceeded'),
    });
    await expect(exhausted.fetchPlaylist('PLoeu5jm0_o0ThkoZkuoMRyAN4AZ-FhErt')).rejects.toMatchObject({
      code: 'quota_exceeded',
    });

    const limited = new YouTubeAdapter({
      apiKeys: ['k1'],
      fetch: respondWith(403, 'rateLimitExceeded'),
    });
    await expect(limited.fetchPlaylist('PLoeu5jm0_o0ThkoZkuoMRyAN4AZ-FhErt')).rejects.toMatchObject({
      code: 'rate_limited',
    });
  });
});

describe('fetchVideosByIds (YouTube)', () => {
  it('keeps metadata language separate from spoken-audio language', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          items: [
            {
              id: 'clip_1',
              snippet: {
                channelId: 'UCxxxxxxxxxxxxxxxxxxxxxx',
                title: '[EN] Japanese stream highlights',
                description: 'English subtitles',
                defaultLanguage: 'en',
                defaultAudioLanguage: 'ja',
                thumbnails: {},
              },
              contentDetails: { duration: 'PT42S' },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const adapter = new YouTubeAdapter({ apiKeys: ['k1'], fetch: fakeFetch });
    const detail = (await adapter.fetchVideosByIds(['clip_1'])).get('clip_1');

    expect(detail).toMatchObject({
      defaultLanguage: 'en',
      defaultAudioLanguage: 'ja',
    });
  });

  it('times out a hung request even when the caller supplies a daemon signal', async () => {
    const fakeFetch: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) throw new Error('expected a request signal');
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });

    const adapter = new YouTubeAdapter({
      apiKeys: ['k1'],
      fetch: fakeFetch,
      requestTimeoutMs: 10,
    });

    await expect(
      adapter.fetchVideosByIds(['clip_1'], {
        // The worker passes its lifetime signal here. It must not replace the
        // much shorter per-request deadline.
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      code: 'rate_limited',
      message: 'YouTube request aborted (timeout)',
    });
  });
});

describe('fetchStreamsByVideoIds (YouTube)', () => {
  // The whole point of this method: a members-only broadcast is absent from the
  // channel's uploads playlist, so fetchChannelSnapshot can never see it — but
  // videos.list, asked by id, returns its full liveStreamingDetails.
  it('resolves a finished broadcast the uploads playlist never lists', async () => {
    const fakeFetch: typeof fetch = async (url) => {
      expect(String(url)).toContain('liveStreamingDetails');
      return new Response(
        JSON.stringify({
          items: [
            {
              id: '4zIboXXmruI',
              snippet: { title: 'メン限 まじでのんヴぃり', description: '', thumbnails: {} },
              status: { privacyStatus: 'public' },
              liveStreamingDetails: {
                scheduledStartTime: '2026-07-25T12:00:00Z',
                actualStartTime: '2026-07-25T12:06:48Z',
                actualEndTime: '2026-07-25T15:42:48Z',
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const adapter = new YouTubeAdapter({ apiKeys: ['k1'], fetch: fakeFetch });
    const streams = await adapter.fetchStreamsByVideoIds(['4zIboXXmruI']);

    expect(streams).toHaveLength(1);
    expect(streams[0]).toMatchObject({
      platformVideoId: '4zIboXXmruI',
      status: 'ended',
    });
    expect(streams[0]?.actualEndAt?.toISOString()).toBe('2026-07-25T15:42:48.000Z');
  });

  // Deleted / privated ids come back absent rather than as an error, and plain
  // VOD uploads are dropped by mapVideo. Callers diff against what they asked
  // for, so the contract is "fewer results than ids", never a throw.
  it('omits ids the API no longer returns', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const adapter = new YouTubeAdapter({ apiKeys: ['k1'], fetch: fakeFetch });
    await expect(adapter.fetchStreamsByVideoIds(['gone_1', 'gone_2'])).resolves.toEqual([]);
  });
});

describe('parseIsoDuration', () => {
  it('parses minutes-and-seconds (the common case)', () => {
    expect(parseIsoDuration('PT3M37S')).toBe(217);
    expect(parseIsoDuration('PT4M30S')).toBe(270);
  });

  it('parses hour-minute-second', () => {
    expect(parseIsoDuration('PT1H2M3S')).toBe(3723);
  });

  it('parses single-component values', () => {
    expect(parseIsoDuration('PT45S')).toBe(45);
    expect(parseIsoDuration('PT5M')).toBe(300);
    expect(parseIsoDuration('PT2H')).toBe(7200);
  });

  it('returns 0 for live/upcoming streams (PT0S)', () => {
    expect(parseIsoDuration('PT0S')).toBe(0);
  });

  it('returns null for unparseable input', () => {
    expect(parseIsoDuration('')).toBeNull();
    expect(parseIsoDuration('PT')).toBeNull();
    expect(parseIsoDuration('3:37')).toBeNull();
    expect(parseIsoDuration('P1DT2H')).toBeNull();
  });
});

describe('parseChannelInput — Unicode handles', () => {
  it('accepts a CJK @handle', () => {
    // YouTube issues these. An ASCII-only \w class rejected them outright,
    // which made every CJK-handled clip channel impossible to add by hand.
    expect(parseChannelInput('@月見')).toEqual({ kind: 'handle', value: '月見' });
    expect(parseChannelInput('@ぶいすぽ')).toEqual({ kind: 'handle', value: 'ぶいすぽ' });
  });

  it('percent-decodes a CJK handle pasted as a URL', () => {
    expect(parseChannelInput('https://www.youtube.com/@%E6%9C%88%E8%A6%8B')).toEqual({
      kind: 'handle',
      value: '月見',
    });
  });
});

describe('playlist snapshot safety', () => {
  const playlistId = 'PLoeu5jm0_o0ThkoZkuoMRyAN4AZ-FhErt';
  it('bounds successful item reads to four pages and preserves repeated videos at distinct positions', async () => {
    let pages = 0;
    const adapter = new YouTubeAdapter({ apiKeys: ['fixture'], fetch: async (input) => {
      if (!String(input).includes('/playlistItems')) return new Response(JSON.stringify({items:[{id:playlistId}]}));
      const start = pages++ * 50;
      return new Response(JSON.stringify({items:Array.from({length:50},(_,n)=>({contentDetails:{videoId:'same-video'},snippet:{position:start+n}})),nextPageToken:String(pages)}));
    }});
    const snapshot = await adapter.fetchPlaylist(playlistId);
    expect(pages).toBe(4); expect(snapshot.videos).toHaveLength(200);
    expect(snapshot.videos.at(-1)?.position).toBe(199);
  });

  it.each([{}, {items:{},pageInfo:{totalResults:0}}, {items:[],pageInfo:{totalResults:3}}, {items:[null]}])('rejects a malformed channel listing before any hiding: %j', async (page) => {
    const adapter = new YouTubeAdapter({apiKeys:['fixture'],fetch:async()=>new Response(JSON.stringify(page))});
    await expect(adapter.fetchChannelPlaylists('UCtest')).rejects.toThrow('incomplete channel playlist listing');
  });
  it.each([{}, {items:{},pageInfo:{totalResults:0}}, {items:42,pageInfo:{totalResults:0}},
    {items:false,pageInfo:{totalResults:0}}, {items:null,pageInfo:{totalResults:0}}, {items:[{}]},
    {items:[],nextPageToken:'nonprogressing'}, {items:[],pageInfo:{totalResults:3}}])
  ('rejects a malformed page rather than publishing an authoritative empty snapshot: %j', async (invalidPage) => {
    const adapter = new YouTubeAdapter({ apiKeys: ['fixture'], fetch: async (input) => new Response(JSON.stringify(
      String(input).includes('/playlistItems') ? invalidPage : { items: [{ id: playlistId, snippet: { title: 'Test' } }] },
    ), { status: 200 }) });
    await expect(adapter.fetchPlaylist(playlistId)).rejects.toThrow('incomplete playlist snapshot');
  });

  it.each([null, false, 0, {}, {id:'different-playlist'}])('rejects malformed metadata without the retirement error code: %j', async (entry) => {
    const adapter = new YouTubeAdapter({apiKeys:['fixture'],fetch:async()=>new Response(JSON.stringify({items:[entry]}))});
    try { await adapter.fetchPlaylist(playlistId); throw Error('Expected rejection'); }
    catch(error) { expect(error).toMatchObject({message:'YouTube returned incomplete playlist metadata'}); expect((error as {code?:string}).code).not.toBe('not_found'); }
  });

  it.each([{ items: [] }, { pageInfo: { totalResults: 0 } }])('keeps a legitimate empty snapshot distinct from a failed page: %j', async (emptyPage) => {
    const adapter = new YouTubeAdapter({ apiKeys: ['fixture'], fetch: async (input) => new Response(JSON.stringify(
      String(input).includes('/playlistItems') ? emptyPage : { items: [{ id: playlistId, snippet: { title: 'Test' } }] },
    ), { status: 200 }) });
    expect((await adapter.fetchPlaylist(playlistId)).videos).toEqual([]);
  });
});

describe('fetchUploadStreams (YouTube channel metadata cadence)', () => {
  const UC = 'UC' + 'a'.repeat(22);
  const live = (id: string, channelId = UC) => ({
    id,
    snippet: { title: `Live ${id}`, channelId, liveBroadcastContent: 'live', thumbnails: {} },
    status: { privacyStatus: 'public', embeddable: true },
    liveStreamingDetails: { actualStartTime: '2026-10-02T00:00:00Z', concurrentViewers: '7' },
  });
  async function harness(refuse?: { admission: number; error: Error }) {
    const { YouTubeDispatchAuthorization, admissionStartedAt } = await import('./admission');
    const calls: Array<{ op: string; params: Record<string, string> }> = [];
    const admissions: Array<{ bucket: string; keySuffix: string }> = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      const u = new URL(String(input));
      const params = Object.fromEntries([...u.searchParams].filter(([k]) => k !== 'key'));
      if (u.pathname.endsWith('/channels')) {
        calls.push({ op: 'channels.list', params });
        return Response.json({ items: [{ id: params.id, snippet: { title: 'Channel', description: 'about', thumbnails: {} },
          contentDetails: { relatedPlaylists: { uploads: 'UU' + params.id!.slice(2) } } }] });
      }
      if (u.pathname.endsWith('/playlistItems')) {
        calls.push({ op: 'playlistItems.list', params });
        return Response.json({ items: [{ contentDetails: { videoId: 'vid00000001' } }, { contentDetails: { videoId: 'vid00000002' } }] });
      }
      if (u.pathname.endsWith('/videos')) {
        calls.push({ op: 'videos.list', params });
        return Response.json({ items: params.id!.split(',').map((id) => live(id)) });
      }
      throw new Error('unexpected ' + u.pathname);
    };
    const adapter = new YouTubeAdapter({
      apiKeys: ['key123'],
      fetch,
      requireAdmission: true,
      beforeRequest: async (request) => {
        admissions.push({ bucket: request.bucket, keySuffix: request.keySuffix });
        if (admissions.length === refuse?.admission) throw refuse.error;
        const now = Date.now();
        return new YouTubeDispatchAuthorization({ ...request, legacy: false, serverNowMs: now, expiresAtMs: now + 5_000,
          day: '2026-10-02', chargedDays: ['2026-10-02'] }, admissionStartedAt());
      },
    });
    return { adapter, calls, admissions };
  }

  it('reads the uploads playlist and videos.list only, both admitted, deriving UU from the UC id', async () => {
    const { adapter, calls, admissions } = await harness();
    const result = await adapter.fetchUploadStreams(UC, { lastPolledAt: null });
    expect(calls.map((c) => c.op)).toEqual(['playlistItems.list', 'videos.list']);
    expect(calls[0]!.params).toEqual({ playlistId: 'UU' + 'a'.repeat(22), part: 'contentDetails', maxResults: '10' });
    expect(calls[1]!.params).toEqual({ id: 'vid00000001,vid00000002', part: 'snippet,liveStreamingDetails,status' });
    expect(admissions).toEqual([{ bucket: 'ordinary', keySuffix: 'key123' }, { bucket: 'ordinary', keySuffix: 'key123' }]);
    expect(Object.keys(result)).toEqual(['streams']);
    expect(result.streams.map((s) => [s.platformVideoId, s.status])).toEqual([['vid00000001', 'live'], ['vid00000002', 'live']]);
  });

  it('reports each request as it is sent, through every YouTubeAdapter call the external-live check makes', async () => {
    const { adapter } = await harness();
    const onDispatch = vi.fn();
    await adapter.fetchUploadStreams(UC, { lastPolledAt: null }, { onDispatch });
    expect(onDispatch).toHaveBeenCalledTimes(2);
    onDispatch.mockClear();
    await adapter.fetchChannelSnapshot(UC, { lastPolledAt: null }, { onDispatch });
    expect(onDispatch).toHaveBeenCalledTimes(3);
    onDispatch.mockClear();
    await adapter.fetchStreamsByVideoIds(['vid00000001'], { onDispatch });
    expect(onDispatch).toHaveBeenCalledTimes(1);
    onDispatch.mockClear();
    await adapter.resolveChannel(UC, { onDispatch });
    expect(onDispatch).toHaveBeenCalledTimes(1);
  });

  it('has reported the sent request, and not the next, when that next one cannot be admitted', async () => {
    const { adapter, calls } = await harness({ admission: 2, error: new Error('no answer from the ledger') });
    const onDispatch = vi.fn();
    await expect(adapter.fetchUploadStreams(UC, { lastPolledAt: null }, { onDispatch })).rejects.toThrow('no answer from the ledger');
    expect(calls.map((c) => c.op)).toEqual(['playlistItems.list']);
    expect(onDispatch).toHaveBeenCalledTimes(1);
  });

  it('reports nothing when the first request cannot be admitted', async () => {
    const { adapter, calls } = await harness({ admission: 1, error: new Error('no answer from the ledger') });
    const onDispatch = vi.fn();
    await expect(adapter.fetchUploadStreams(UC, { lastPolledAt: null }, { onDispatch })).rejects.toThrow('no answer from the ledger');
    expect(calls).toEqual([]);
    expect(onDispatch).not.toHaveBeenCalled();
  });

  it('returns the same streams as the full snapshot, including the public-embedding filter', async () => {
    const { adapter } = await harness();
    const full = await adapter.fetchChannelSnapshot(UC, { lastPolledAt: null }, { requirePublicEmbedding: true });
    const uploads = await adapter.fetchUploadStreams(UC, { lastPolledAt: null }, { requirePublicEmbedding: true });
    expect(uploads.streams).toEqual(full.streams);
  });

  it('falls back to the full snapshot for an id that is not a UC channel id, without the channel part', async () => {
    const { adapter, calls, admissions } = await harness();
    const result = await adapter.fetchUploadStreams('legacy-channel', { lastPolledAt: null });
    expect(calls.map((c) => c.op)).toEqual(['channels.list', 'playlistItems.list', 'videos.list']);
    expect(admissions).toHaveLength(3);
    expect(Object.keys(result)).toEqual(['streams']);
    expect(result.streams).toHaveLength(2);
  });

  it('leaves fetchChannelSnapshot at three admitted calls with the channel metadata', async () => {
    const { adapter, calls, admissions } = await harness();
    const snapshot = await adapter.fetchChannelSnapshot(UC, { lastPolledAt: null });
    expect(calls.map((c) => c.op)).toEqual(['channels.list', 'playlistItems.list', 'videos.list']);
    expect(admissions).toHaveLength(3);
    expect(snapshot.channel).toEqual({ displayName: 'Channel', avatarUrl: null, bannerUrl: null, description: 'about' });
  });

  it('is exposed on the shared youtubeAdapter singleton', async () => {
    const { youtubeAdapter } = await import('./index');
    expect(typeof youtubeAdapter.fetchUploadStreams).toBe('function');
  });

  it('reports every request through the singleton, one observer call per fetch', async () => {
    const { setYouTubeQuotaAdmission, youtubeAdapter } = await import('./index');
    const { YouTubeDispatchAuthorization, admissionStartedAt } = await import('./admission');
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/channels')) return Response.json({ items: [{ id: UC, snippet: { title: 'Channel', thumbnails: {} }, contentDetails: { relatedPlaylists: { uploads: 'UU' + UC.slice(2) } } }] });
      if (path.endsWith('/playlistItems')) return Response.json({ items: [{ contentDetails: { videoId: 'vid00000001' } }] });
      return Response.json({ items: [live('vid00000001')] });
    });
    vi.stubEnv('YOUTUBE_API_KEYS', 'key123');
    vi.stubGlobal('fetch', fetcher);
    setYouTubeQuotaAdmission(async (request) => {
      const now = Date.now();
      return new YouTubeDispatchAuthorization({ ...request, legacy: false, serverNowMs: now, expiresAtMs: now + 5_000,
        day: '2026-10-02', chargedDays: ['2026-10-02'] }, admissionStartedAt());
    });
    const onDispatch = vi.fn();
    const counted = async (call: () => Promise<unknown>) => {
      fetcher.mockClear();
      onDispatch.mockClear();
      await call();
      expect(fetcher).toHaveBeenCalled();
      expect(onDispatch).toHaveBeenCalledTimes(fetcher.mock.calls.length);
    };
    try {
      await counted(() => youtubeAdapter.resolveChannel('@handle', { onDispatch }));
      await counted(() => youtubeAdapter.fetchChannelSnapshot(UC, { lastPolledAt: null }, { onDispatch }));
      await counted(() => youtubeAdapter.fetchUploadStreams(UC, { lastPolledAt: null }, { onDispatch }));
      await counted(() => youtubeAdapter.fetchStreamsByVideoIds(['vid00000001'], { onDispatch }));
    } finally {
      setYouTubeQuotaAdmission(undefined);
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});

describe('youtubeMembersPlaylistId', () => {
  it('derives UUMO plus the id without UC from a UC channel id', () => {
    expect(youtubeMembersPlaylistId('UCPkKpOHxEDcwmUAnRpIu-Ng')).toBe('UUMOPkKpOHxEDcwmUAnRpIu-Ng');
    expect(youtubeMembersPlaylistId('UC' + 'a'.repeat(22))).toBe('UUMO' + 'a'.repeat(22));
  });

  it.each(['UUPkKpOHxEDcwmUAnRpIu-Ng', 'UUMOPkKpOHxEDcwmUAnRpIu-Ng', 'UCshort', '', 'legacy-channel',
    'UC' + 'a'.repeat(23), ' UCPkKpOHxEDcwmUAnRpIu-Ng', 'UCPkKpOHxEDcwmUAnRpIu-N$'])('returns null for any other id shape: %j', (id) => {
    expect(youtubeMembersPlaylistId(id)).toBeNull();
  });
});

// The availability lane checks a response's nextPageToken with this before it asks for the next page,
// so a token the adapter would refuse ends the walk as unjudged instead of costing a unit (review round 1).
describe('isYouTubeMembersPageToken', () => {
  it.each(['EAAaBlBUOkNESQ', 'A', 'A-_9'.repeat(64)])('accepts the request pattern: %j', (token) => {
    expect(isYouTubeMembersPageToken(token)).toBe(true);
  });

  it.each(['', 'a b', 'a/b=', 'A'.repeat(257), 'tok\n', 5, null, undefined])('refuses anything else: %j', (token) => {
    expect(isYouTubeMembersPageToken(token)).toBe(false);
  });

  it('is the same check fetchMembersPage applies before admission, and is re-exported from the package root', async () => {
    const root = await import('../index');
    expect(root.isYouTubeMembersPageToken).toBe(isYouTubeMembersPageToken);
    const fetcher = vi.fn();
    const adapter = new YouTubeAdapter({ apiKeys: ['key123'], fetch: fetcher as never });
    await expect(adapter.fetchMembersPage('UC' + 'a'.repeat(22), { pageToken: 'a/b=' })).rejects.toMatchObject({ code: 'bad_request' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('fetchMembersPage (YouTube members-only playlist)', () => {
  const UC = 'UC' + 'b'.repeat(22);
  const UUMO = 'UUMO' + 'b'.repeat(22);
  const FIELDS = 'nextPageToken,pageInfo(totalResults),items(contentDetails(videoId,videoPublishedAt))';
  const INVALID = 'YouTube returned an invalid members page';
  /** An 11-character video id. */
  const vid = (n: number) => `m${String(n).padStart(10, '0')}`;
  const item = (videoId: unknown, videoPublishedAt?: unknown) =>
    ({ contentDetails: videoPublishedAt === undefined ? { videoId } : { videoId, videoPublishedAt } });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const apiError = (status: number, reason?: string) =>
    json({ error: { code: status, message: 'fixture', errors: reason ? [{ domain: 'youtube.playlistItem', reason }] : [] } }, status);

  async function harness(respond: (params: Record<string, string>) => Response, options: { admissionError?: unknown } = {}) {
    const { YouTubeDispatchAuthorization, admissionStartedAt } = await import('./admission');
    const requests: Array<{ path: string; params: Record<string, string>; signal: AbortSignal | null | undefined }> = [];
    const admissions: Array<{ request: YouTubeAdmissionRequest; signal: AbortSignal | undefined }> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const u = new URL(String(input));
      const params = Object.fromEntries([...u.searchParams].filter(([k]) => k !== 'key'));
      requests.push({ path: u.pathname, params, signal: init?.signal });
      return respond(params);
    };
    const adapter = new YouTubeAdapter({
      apiKeys: ['key123'],
      fetch,
      requireAdmission: true,
      beforeRequest: async (request, signal) => {
        admissions.push({ request: { ...request }, signal });
        if (options.admissionError) throw options.admissionError;
        const now = Date.now();
        return new YouTubeDispatchAuthorization({ ...request, legacy: false, serverNowMs: now, expiresAtMs: now + 5_000,
          day: '2026-11-05', chargedDays: ['2026-11-05'] }, admissionStartedAt());
      },
    });
    return { adapter, requests, admissions };
  }

  async function rejection(promise: Promise<unknown>): Promise<unknown> {
    try { await promise; } catch (error) { return error; }
    throw new Error('Expected rejection');
  }

  describe('request', () => {
    it('reads page 1 of UUMO with the field filter and no pageToken, through exactly one ordinary admission', async () => {
      const { adapter, requests, admissions } = await harness(() => json({ items: [], pageInfo: { totalResults: 0 } }));
      await adapter.fetchMembersPage(UC);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.path).toBe('/youtube/v3/playlistItems');
      expect(requests[0]!.params).toEqual({ playlistId: UUMO, part: 'contentDetails', maxResults: '50', fields: FIELDS });
      expect(admissions.map((a) => a.request)).toEqual([{ bucket: 'ordinary', keySuffix: 'key123', attempts: 1 }]);
    });

    it('sends pageToken only when given', async () => {
      const { adapter, requests, admissions } = await harness(() => json({}));
      await adapter.fetchMembersPage(UC, { pageToken: 'EAAaBlBUOkNESQ' });
      expect(requests[0]!.params).toEqual({ playlistId: UUMO, part: 'contentDetails', maxResults: '50', fields: FIELDS, pageToken: 'EAAaBlBUOkNESQ' });
      await adapter.fetchMembersPage(UC, { pageToken: undefined });
      expect(requests[1]!.params).not.toHaveProperty('pageToken');
      expect(admissions).toHaveLength(2);
    });

    it('accepts a 256-character token', async () => {
      const { adapter, requests } = await harness(() => json({}));
      await adapter.fetchMembersPage(UC, { pageToken: 'A-_9'.repeat(64) });
      expect(requests[0]!.params.pageToken).toBe('A-_9'.repeat(64));
    });

    it('forwards the signal to admission and the request, and reports the dispatch before the fetch', async () => {
      const onDispatch = vi.fn();
      let dispatchedBeforeFetch = -1;
      const { adapter, requests, admissions } = await harness(() => {
        dispatchedBeforeFetch = onDispatch.mock.calls.length;
        return json({});
      });
      const controller = new AbortController();
      await adapter.fetchMembersPage(UC, { signal: controller.signal, onDispatch });
      expect(onDispatch).toHaveBeenCalledTimes(1);
      expect(dispatchedBeforeFetch).toBe(1);
      expect(admissions[0]!.signal).toBe(controller.signal);
      const requestSignal = requests[0]!.signal;
      expect(requestSignal?.aborted).toBe(false);
      controller.abort();
      expect(requestSignal?.aborted).toBe(true);
    });

    it('spends nothing when the signal is already aborted', async () => {
      const { adapter, requests, admissions } = await harness(() => json({}));
      const controller = new AbortController();
      controller.abort();
      await expect(adapter.fetchMembersPage(UC, { signal: controller.signal })).rejects.toBeDefined();
      expect(admissions).toHaveLength(0);
      expect(requests).toHaveLength(0);
    });

    it.each(['UUPkKpOHxEDcwmUAnRpIu-Ng', 'legacy-channel', '', 'UC' + 'a'.repeat(23)])
    ('refuses a channel id that is not a UC id with bad_request, before admission and fetch: %j', async (id) => {
      const { adapter, requests, admissions } = await harness(() => json({}));
      await expect(adapter.fetchMembersPage(id)).rejects.toMatchObject({ name: 'PlatformError', code: 'bad_request' });
      expect(admissions).toHaveLength(0);
      expect(requests).toHaveLength(0);
    });

    it.each(['', 'A'.repeat(257), 'tok en', 'tok=', 'tok/next', 'tök', null, 5])
    ('refuses a malformed pageToken with bad_request, before admission and fetch: %j', async (pageToken) => {
      const { adapter, requests, admissions } = await harness(() => json({}));
      await expect(adapter.fetchMembersPage(UC, { pageToken: pageToken as string })).rejects.toMatchObject({ name: 'PlatformError', code: 'bad_request' });
      expect(admissions).toHaveLength(0);
      expect(requests).toHaveLength(0);
    });
  });

  describe('parsing', () => {
    it('returns ids in playlist order, the earliest videoPublishedAt, the token and totalResults', async () => {
      const { adapter } = await harness(() => json({
        nextPageToken: 'EAAaBlBUOkNESQ',
        pageInfo: { totalResults: 58 },
        items: [
          item(vid(3), '2026-11-04T10:00:00Z'),
          item(vid(1), '2026-10-01T21:00:00+09:00'),
          item(vid(2), '2026-10-20T08:30:00.250Z'),
        ],
      }));
      await expect(adapter.fetchMembersPage(UC)).resolves.toEqual({
        noMembers: false,
        ids: [vid(3), vid(1), vid(2)],
        oldestPublishedAt: '2026-10-01T12:00:00.000Z',
        allPublishedAt: true,
        nextPageToken: 'EAAaBlBUOkNESQ',
        totalResults: 58,
      });
    });

    it('takes the minimum over the items that carry videoPublishedAt, and reports that not all do', async () => {
      const { adapter } = await harness(() => json({
        items: [item(vid(9)), item(vid(8), '2026-10-30T00:00:00Z'), item(vid(7), '2026-10-29T00:00:00Z')],
      }));
      await expect(adapter.fetchMembersPage(UC)).resolves.toEqual({
        noMembers: false, ids: [vid(9), vid(8), vid(7)], oldestPublishedAt: '2026-10-29T00:00:00.000Z',
        allPublishedAt: false, nextPageToken: null, totalResults: null,
      });
    });

    it('gives a null oldestPublishedAt when no item carries one', async () => {
      const { adapter } = await harness(() => json({ items: [item(vid(1)), item(vid(2))], pageInfo: { totalResults: 2 } }));
      await expect(adapter.fetchMembersPage(UC)).resolves.toMatchObject({ ids: [vid(1), vid(2)], oldestPublishedAt: null, allPublishedAt: false, totalResults: 2 });
    });

    it.each([
      [{ pageInfo: { totalResults: 0 } }, 0],
      [{ items: [], pageInfo: { totalResults: 0 } }, 0],
      [{}, null],
      [{ items: [] }, null],
      [{ pageInfo: {} }, null],
    ])('treats an empty page as empty, with allPublishedAt true: %j', async (body, totalResults) => {
      const { adapter } = await harness(() => json(body));
      await expect(adapter.fetchMembersPage(UC)).resolves.toEqual({
        noMembers: false, ids: [], oldestPublishedAt: null, allPublishedAt: true, nextPageToken: null, totalResults,
      });
    });

    it('accepts a full page of 50 items', async () => {
      const ids = Array.from({ length: 50 }, (_, n) => vid(n));
      const { adapter } = await harness(() => json({ items: ids.map((id) => item(id, '2026-10-01T00:00:00Z')), nextPageToken: 'next_page-2' }));
      await expect(adapter.fetchMembersPage(UC)).resolves.toMatchObject({ ids, nextPageToken: 'next_page-2', allPublishedAt: true });
    });
  });

  describe('malformed pages throw a PlatformError with no code, so nothing is written', () => {
    const ok = (n: number) => item(vid(n), '2026-10-01T00:00:00Z');
    it.each<[string, unknown]>([
      ['a body that is null', null],
      ['a body that is an array', []],
      ['a body that is a string', 'items'],
      ['items that are an object', { items: {} }],
      ['items that are null', { items: null }],
      ['items that are a string', { items: 'x' }],
      ['more than 50 items', { items: Array.from({ length: 51 }, (_, n) => ok(n)) }],
      ['a null item', { items: [ok(1), null] }],
      ['an item with no contentDetails', { items: [ok(1), {}] }],
      ['an item with no videoId', { items: [ok(1), { contentDetails: {} }] }],
      ['a short videoId', { items: [item('short')] }],
      ['a 12-character videoId', { items: [item('abcdefghijkl')] }],
      ['a videoId with a bad character', { items: [item('abc$efghijk')] }],
      ['a numeric videoId', { items: [item(12345678901)] }],
      ['a duplicate id within the page', { items: [ok(1), ok(2), ok(1)] }],
      ['an empty nextPageToken', { items: [ok(1)], nextPageToken: '' }],
      ['a numeric nextPageToken', { items: [ok(1)], nextPageToken: 5 }],
      ['a null nextPageToken', { items: [ok(1)], nextPageToken: null }],
      ['a negative totalResults', { items: [ok(1)], pageInfo: { totalResults: -1 } }],
      ['a fractional totalResults', { items: [ok(1)], pageInfo: { totalResults: 1.5 } }],
      ['a string totalResults', { items: [ok(1)], pageInfo: { totalResults: '58' } }],
      ['a null totalResults', { items: [ok(1)], pageInfo: { totalResults: null } }],
      ['an unsafe totalResults', { items: [ok(1)], pageInfo: { totalResults: 2 ** 53 } }],
      ['a pageInfo that is not an object', { items: [ok(1)], pageInfo: 'x' }],
      ['an unparseable videoPublishedAt', { items: [item(vid(1), 'not a date')] }],
      ['an out-of-range videoPublishedAt', { items: [item(vid(1), '2026-13-45T00:00:00Z')] }],
      ['a loosely parseable videoPublishedAt', { items: [item(vid(1), '1')] }],
      ['a date-only videoPublishedAt', { items: [item(vid(1), '2026-10-01')] }],
      ['a numeric videoPublishedAt', { items: [item(vid(1), 1_700_000_000_000)] }],
      ['a null videoPublishedAt', { items: [item(vid(1), null)] }],
    ])('%s', async (_label, body) => {
      const { adapter, admissions } = await harness(() => json(body));
      const error = await rejection(adapter.fetchMembersPage(UC));
      expect(error).toBeInstanceOf(PlatformError);
      expect(error).toMatchObject({ name: 'PlatformError', message: INVALID });
      expect((error as PlatformError).code).toBeUndefined();
      expect(admissions).toHaveLength(1);
    });
  });

  describe('error mapping', () => {
    it.each<[number, string | undefined, string]>([
      [404, 'playlistNotFound', 'playlistNotFound'],
      [404, undefined, 'notFound'],
      [404, 'videoNotFound', 'notFound'],
      [403, 'playlistItemsNotAccessible', 'playlistItemsNotAccessible'],
    ])('maps %i %s to no members (%s), after the unit was debited', async (status, reason, expected) => {
      const { adapter, admissions, requests } = await harness(() => apiError(status, reason));
      await expect(adapter.fetchMembersPage(UC)).resolves.toEqual({ noMembers: true, reason: expected });
      expect(admissions).toHaveLength(1);
      expect(requests).toHaveLength(1);
    });

    it('maps a 404 whose body is not JSON to notFound', async () => {
      const { adapter } = await harness(() => new Response('<html>gone</html>', { status: 404 }));
      await expect(adapter.fetchMembersPage(UC)).resolves.toEqual({ noMembers: true, reason: 'notFound' });
    });

    it.each<[number, string | undefined, string | undefined]>([
      [403, 'forbidden', 'unauthorized'],
      [401, 'authError', 'unauthorized'],
      [403, 'quotaExceeded', 'quota_exceeded'],
      [429, undefined, 'rate_limited'],
      [403, 'rateLimitExceeded', 'rate_limited'],
      [400, 'invalidPageToken', 'bad_request'],
      [500, 'backendError', undefined],
      [503, undefined, undefined],
    ])('rethrows %i %s unchanged', async (status, reason, code) => {
      const { adapter } = await harness(() => apiError(status, reason));
      const error = await rejection(adapter.fetchMembersPage(UC));
      expect(error).toBeInstanceOf(PlatformError);
      expect((error as PlatformError).code).toBe(code);
    });

    it.each([
      ['an exhausted admission', new PlatformError('YouTube admission denied: daily budget', undefined, 'quota_exceeded')],
      ['an unhealthy transport', new PlatformError('YouTube transport requires reconciliation: x', undefined, 'transport_unhealthy')],
      ['an unknown admission outcome', new Error('no answer from the ledger')],
    ])('rethrows %s unchanged, with no request sent', async (_label, admissionError) => {
      const { adapter, requests } = await harness(() => json({}), { admissionError });
      await expect(adapter.fetchMembersPage(UC)).rejects.toBe(admissionError);
      expect(requests).toHaveLength(0);
    });
  });

  describe('singleton', () => {
    it('is exposed on the shared youtubeAdapter singleton and re-exported from the package root', async () => {
      const { youtubeAdapter } = await import('./index');
      expect(typeof youtubeAdapter.fetchMembersPage).toBe('function');
      const root = await import('../index');
      expect(root.youtubeMembersPlaylistId).toBe(youtubeMembersPlaylistId);
    });

    it('charges the singleton through the installed admission, once per page', async () => {
      const { setYouTubeQuotaAdmission, youtubeAdapter } = await import('./index');
      const { YouTubeDispatchAuthorization, admissionStartedAt } = await import('./admission');
      const fetcher = vi.fn(async (input: string | URL | Request) => {
        const u = new URL(String(input));
        expect(u.pathname).toBe('/youtube/v3/playlistItems');
        expect(u.searchParams.get('playlistId')).toBe(UUMO);
        return json({ items: [item(vid(1), '2026-10-01T00:00:00Z')], pageInfo: { totalResults: 1 } });
      });
      const admitted: YouTubeAdmissionRequest[] = [];
      vi.stubEnv('YOUTUBE_API_KEYS', 'key123');
      vi.stubGlobal('fetch', fetcher);
      setYouTubeQuotaAdmission(async (request) => {
        admitted.push({ ...request });
        const now = Date.now();
        return new YouTubeDispatchAuthorization({ ...request, legacy: false, serverNowMs: now, expiresAtMs: now + 5_000,
          day: '2026-11-05', chargedDays: ['2026-11-05'] }, admissionStartedAt());
      });
      try {
        await expect(youtubeAdapter.fetchMembersPage(UC)).resolves.toMatchObject({ noMembers: false, ids: [vid(1)], totalResults: 1 });
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(admitted).toEqual([{ bucket: 'ordinary', keySuffix: 'key123', attempts: 1 }]);
      } finally {
        setYouTubeQuotaAdmission(undefined);
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    });

    it('fails closed on the singleton when no admission is installed', async () => {
      const { setYouTubeQuotaAdmission, youtubeAdapter } = await import('./index');
      const fetcher = vi.fn(async () => json({}));
      setYouTubeQuotaAdmission(undefined);
      vi.stubEnv('YOUTUBE_API_KEYS', 'key123');
      vi.stubGlobal('fetch', fetcher);
      try {
        await expect(youtubeAdapter.fetchMembersPage(UC)).rejects.toMatchObject({ code: 'quota_exceeded' });
        expect(fetcher).not.toHaveBeenCalled();
      } finally {
        setYouTubeQuotaAdmission(undefined);
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    });
  });
});

describe('fetchVideoStatuses (archive availability)', () => {
  const FIELDS = 'items(id,status(privacyStatus,uploadStatus))';
  const INVALID = 'YouTube returned an invalid video status page';
  /** An 11-character video id. */
  const vid = (n: number) => `v${String(n).padStart(10, '0')}`;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const apiError = (status: number, reason: string) =>
    json({ error: { code: status, message: 'fixture', errors: [{ domain: 'youtube.quota', reason }] } }, status);
  const status = (id: unknown, privacyStatus?: unknown, uploadStatus?: unknown) =>
    ({ id, status: { ...(privacyStatus === undefined ? {} : { privacyStatus }), ...(uploadStatus === undefined ? {} : { uploadStatus }) } });

  async function harness(respond: (params: Record<string, string>) => Response) {
    const { YouTubeDispatchAuthorization, admissionStartedAt } = await import('./admission');
    const requests: Array<{ path: string; params: Record<string, string> }> = [];
    const admissions: YouTubeAdmissionRequest[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      const u = new URL(String(input));
      const params = Object.fromEntries([...u.searchParams].filter(([k]) => k !== 'key'));
      requests.push({ path: u.pathname, params });
      return respond(params);
    };
    const adapter = new YouTubeAdapter({
      apiKeys: ['key123'],
      fetch,
      requireAdmission: true,
      beforeRequest: async (request) => {
        admissions.push({ ...request });
        const now = Date.now();
        return new YouTubeDispatchAuthorization({ ...request, legacy: false, serverNowMs: now, expiresAtMs: now + 5_000,
          day: '2026-11-06', chargedDays: ['2026-11-06'] }, admissionStartedAt());
      },
    });
    return { adapter, requests, admissions };
  }

  it('asks videos.list for the status of the ids, with the field filter, through exactly one ordinary admission', async () => {
    const { adapter, requests, admissions } = await harness(() => json({ items: [] }));
    await adapter.fetchVideoStatuses([vid(1), vid(2)]);
    expect(requests).toEqual([{ path: '/youtube/v3/videos', params: { part: 'status', id: `${vid(1)},${vid(2)}`, fields: FIELDS } }]);
    expect(admissions).toEqual([{ bucket: 'ordinary', keySuffix: 'key123', attempts: 1 }]);
  });

  it('returns the items in response order, with null for a missing status field', async () => {
    const { adapter } = await harness(() => json({ items: [
      status(vid(2), 'public', 'processed'), status(vid(1), 'private'), status(vid(3), undefined, 'deleted'), { id: vid(4) },
    ] }));
    await expect(adapter.fetchVideoStatuses([vid(1), vid(2), vid(3), vid(4), vid(5)])).resolves.toEqual({ items: [
      { id: vid(2), privacyStatus: 'public', uploadStatus: 'processed' },
      { id: vid(1), privacyStatus: 'private', uploadStatus: null },
      { id: vid(3), privacyStatus: null, uploadStatus: 'deleted' },
      { id: vid(4), privacyStatus: null, uploadStatus: null },
    ] });
  });

  it.each([[{}], [{ items: [] }]])('treats a body without items as no items: %j', async (body) => {
    const { adapter } = await harness(() => json(body));
    await expect(adapter.fetchVideoStatuses([vid(1)])).resolves.toEqual({ items: [] });
  });

  it.each([
    ['an empty list', []],
    ['51 ids', Array.from({ length: 51 }, (_, i) => vid(i))],
    ['a malformed id', ['short']],
    ['an id with a comma', ['abc,defghij']],
    ['a duplicate id', [vid(1), vid(1)]],
    ['a non-string id', [5]],
  ])('refuses %s with bad_request, before admission and fetch', async (_name, ids) => {
    const { adapter, requests, admissions } = await harness(() => json({}));
    await expect(adapter.fetchVideoStatuses(ids as string[])).rejects.toMatchObject({ name: 'PlatformError', code: 'bad_request' });
    expect(admissions).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it.each([
    ['an unrequested id', { items: [status(vid(9), 'public')] }],
    ['a duplicate item', { items: [status(vid(1), 'public'), status(vid(1), 'public')] }],
    ['items that is not an array', { items: { id: vid(1) } }],
    ['an item without an id', { items: [{ status: { privacyStatus: 'public' } }] }],
    ['a non-string privacyStatus', { items: [status(vid(1), 3)] }],
    ['a non-object status', { items: [{ id: vid(1), status: 'public' }] }],
    ['a body that is not an object', [1]],
  ])('throws on %s, so the caller writes nothing', async (_name, body) => {
    const { adapter } = await harness(() => json(body));
    const error = await adapter.fetchVideoStatuses([vid(1), vid(2)]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlatformError);
    expect((error as PlatformError).message).toBe(INVALID);
    expect((error as PlatformError).code).toBeUndefined();
  });

  it('rethrows provider errors with their code', async () => {
    const { adapter } = await harness(() => apiError(403, 'quotaExceeded'));
    await expect(adapter.fetchVideoStatuses([vid(1)])).rejects.toMatchObject({ name: 'PlatformError', code: 'quota_exceeded' });
  });
});
