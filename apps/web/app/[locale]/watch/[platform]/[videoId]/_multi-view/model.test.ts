import { describe, expect, it } from 'vitest';
import {
  LAYOUT_RESTORE_MAX_AGE_MS,
  PRIMARY_TILE_KEY,
  audioAfterMainChange,
  isLayoutFresh,
  buildCandidatesById,
  dedupeSelection,
  externalToCandidate,
  guestCandidates,
  findLinkedCandidate,
  linkToCandidate,
  samePlayback,
  activationAutoplayKeys,
  adoptSelectedAliases,
  primaryToCandidate,
  availableTileKeys,
  normalizeOrder,
  pendingAutoplayAfterSelection,
  resolveActivatedStreamTiles,
  resolveHeroKey,
  resolveSecondarySlots,
  settlePendingAutoplay,
  shouldRequestMultiViewAutoplay,
  slotGridArea,
  swapInOrder,
  type LiveCandidate,
  type MultiViewPrimary,
} from './model';

it('follows a same-platform external restart using the selected tile key',()=>{
  const external={streamId:'old',externalStreamerId:'person',platform:'youtube' as const,platformVideoId:'old-video',
    title:'Old',thumbnailUrl:null,status:'live' as const,displayName:'Person',avatarUrl:null,channelHandle:null};
  const old=externalToCandidate(external);
  const current=externalToCandidate({...external,streamId:'new',platformVideoId:'new-video',title:'New'});
  const primary:MultiViewPrimary={streamId:'host',platform:'youtube',videoId:'host-video',channelHandle:null,channelDisplayName:'Host',thumbnailUrl:null};
  const map=buildCandidatesById(primary,[old],[],[current]);
  expect(map.get('old')).toMatchObject({id:'old',platformVideoId:'new-video',title:'New'});
  const otherPlatform=externalToCandidate({...external,streamId:'twitch',platform:'twitch'});
  expect(buildCandidatesById(primary,[old],[],[otherPlatform]).get('old')?.platformVideoId).toBe('old-video');
});

describe('guest discovery in the replacement path', () => {
  const external={streamId:'A',externalStreamerId:'person',platform:'youtube' as const,platformVideoId:'A-video',
    title:'Guest',thumbnailUrl:null,status:'live' as const,displayName:'Person',avatarUrl:null,channelHandle:null};
  const primary:MultiViewPrimary={streamId:'host',platform:'youtube',videoId:'host-video',channelHandle:null,channelDisplayName:'Host',thumbnailUrl:null};
  const discovered=(hosts:string[],over={})=>({...externalToCandidate({...external,...over}),guestOf:hosts});

  it('never lets discovery replace a tile this host advanced, even after this host drops it', () => {
    // Selected B came from this host's own data; the discovery snapshot still says A.
    const ownB=externalToCandidate({...external,streamId:'B',platformVideoId:'B-video'});
    expect(buildCandidatesById(primary,[ownB],[],[],[discovered(['Other'])]).get('B')?.platformVideoId).toBe('B-video');
  });

  it('keeps a discovery-keyed tile that this host advanced when discovery still holds its old key', () => {
    // Selected as discovery A; this host then moved it to B, keeping the key "A".
    const advanced={...externalToCandidate({...external,streamId:'B',platformVideoId:'B-video'}),id:'A'};
    const map=buildCandidatesById(primary,[advanced],[],[],[discovered(['Other'])]);
    expect(map.get('A')?.platformVideoId).toBe('B-video');
    expect(map.get('A')?.guestOf).toBeUndefined();
  });

  it('advances a tile discovery supplied, and this host still wins for the same account', () => {
    const selected=discovered(['Other']);
    const restarted=discovered(['Other'],{streamId:'C',platformVideoId:'C-video'});
    expect(buildCandidatesById(primary,[selected],[],[],[restarted]).get('A')?.platformVideoId).toBe('C-video');
    const ownD=externalToCandidate({...external,streamId:'D',platformVideoId:'D-video'});
    expect(buildCandidatesById(primary,[selected],[],[ownD],[restarted]).get('A')?.platformVideoId).toBe('D-video');
  });

  it('refreshes the host tag when only the host list changes, and reuses an unchanged payload', () => {
    const selected=discovered(['Host B']);
    const moved=buildCandidatesById(primary,[selected],[],[],[discovered(['Host C'])]).get('A');
    expect(moved?.guestOf).toEqual(['Host C']);
    expect(buildCandidatesById(primary,[selected],[],[],[discovered(['Host B'])]).get('A')).toBe(selected);
  });
});

describe('multi-view hero and mute helpers', () => {

  it('falls back to primary when the hero tile disappears', () => {
    const available = availableTileKeys([{ kind: 'stream', candidateId: 'a' }]);
    expect(resolveHeroKey('stream:gone', available)).toBe(PRIMARY_TILE_KEY);
    expect(resolveHeroKey('stream:a', available)).toBe('stream:a');
  });

  it('keeps every audio choice when the main tile moves by default', () => {
    const audible = new Set([PRIMARY_TILE_KEY, 'stream:b']);
    expect(audioAfterMainChange(audible, 'stream:a', false)).toBe(audible);
  });

  it('hands audio to the new main tile alone when audio follows main', () => {
    const audible = new Set([PRIMARY_TILE_KEY, 'stream:b']);
    expect([...audioAfterMainChange(audible, 'stream:a', true)]).toEqual(['stream:a']);
  });

  it('never gives audio to a chat tile, even when audio follows main', () => {
    const audible = new Set([PRIMARY_TILE_KEY]);
    expect(audioAfterMainChange(audible, 'chat:a', true)).toBe(audible);
  });
});

describe('one-shot multi-view autoplay', () => {
  const twitchStream = { kind: 'stream' as const, candidateId: 'twitch-guest' };

  it('does not resume a settled Twitch tile after the picker opens and closes', () => {
    for (const tileKey of [PRIMARY_TILE_KEY, 'stream:twitch-guest']) {
      let pending = activationAutoplayKeys([twitchStream]);

      expect(
        shouldRequestMultiViewAutoplay('twitch', tileKey, pending, false),
      ).toBe(true);
      expect(
        shouldRequestMultiViewAutoplay('twitch', tileKey, pending, true),
      ).toBe(false);

      // PLAY consumes the activation request. A later user PAUSE is idempotent.
      pending = settlePendingAutoplay(pending, tileKey);
      pending = settlePendingAutoplay(pending, tileKey);

      expect(
        shouldRequestMultiViewAutoplay('twitch', tileKey, pending, true),
      ).toBe(false);
      expect(
        shouldRequestMultiViewAutoplay('twitch', tileKey, pending, false),
      ).toBe(false);

      // Another explicit activation may request playback again.
      pending = activationAutoplayKeys([twitchStream]);
      expect(
        shouldRequestMultiViewAutoplay('twitch', tileKey, pending, false),
      ).toBe(true);
    }
  });

  it('arms only streams newly added to an already-active picker selection', () => {
    const existing = { kind: 'stream' as const, candidateId: 'existing' };
    const added = { kind: 'stream' as const, candidateId: 'added' };
    const chat = { kind: 'chat' as const, candidateId: 'chat-only' };

    const pending = pendingAutoplayAfterSelection(
      new Set(),
      [existing],
      [existing, added, chat],
    );

    expect([...pending]).toEqual(['stream:added']);
    expect(
      shouldRequestMultiViewAutoplay('twitch', 'stream:existing', pending, false),
    ).toBe(false);
    expect(
      shouldRequestMultiViewAutoplay('twitch', 'stream:added', pending, false),
    ).toBe(true);
  });
});

describe('multi-view slot order', () => {
  const items = [
    { kind: 'stream' as const, candidateId: 'a' },
    { kind: 'chat' as const, candidateId: 'b' },
  ];

  it('derives an order when none was stored', () => {
    expect(normalizeOrder([], items)).toEqual([PRIMARY_TILE_KEY, 'stream:a', 'chat:b']);
  });

  it('keeps the stored order and appends newly added tiles at the end', () => {
    const stored = ['stream:a', PRIMARY_TILE_KEY];
    expect(normalizeOrder(stored, items)).toEqual([
      'stream:a',
      PRIMARY_TILE_KEY,
      'chat:b',
    ]);
  });

  it('drops keys whose tile is gone and never loses the primary', () => {
    const stored = ['stream:gone', 'chat:b', PRIMARY_TILE_KEY];
    expect(normalizeOrder(stored, items)).toEqual([
      'chat:b',
      PRIMARY_TILE_KEY,
      'stream:a',
    ]);
  });

  it('dedupes a corrupted order', () => {
    const stored = [PRIMARY_TILE_KEY, PRIMARY_TILE_KEY, 'stream:a', 'stream:a'];
    expect(normalizeOrder(stored, items)).toEqual([
      PRIMARY_TILE_KEY,
      'stream:a',
      'chat:b',
    ]);
  });

  it('promoting is a swap with slot 0', () => {
    const order = [PRIMARY_TILE_KEY, 'stream:a', 'chat:b'];
    expect(swapInOrder(order, order[0]!, 'chat:b')).toEqual([
      'chat:b',
      'stream:a',
      PRIMARY_TILE_KEY,
    ]);
  });

  it('swapping is symmetric and leaves other slots untouched', () => {
    const order = [PRIMARY_TILE_KEY, 'stream:a', 'chat:b'];
    expect(swapInOrder(order, 'stream:a', 'chat:b')).toEqual([
      PRIMARY_TILE_KEY,
      'chat:b',
      'stream:a',
    ]);
    expect(swapInOrder(order, 'chat:b', 'stream:a')).toEqual(
      swapInOrder(order, 'stream:a', 'chat:b'),
    );
  });

  it('ignores a swap naming a key that is not in the order', () => {
    const order = [PRIMARY_TILE_KEY, 'stream:a'];
    expect(swapInOrder(order, 'stream:a', 'stream:missing')).toEqual(order);
    expect(swapInOrder(order, 'stream:a', 'stream:a')).toEqual(order);
  });
});

describe('multi-view slot geometry', () => {
  it('gives every slot a distinct cell for each supported tile count', () => {
    for (let tiles = 1; tiles <= 9; tiles += 1) {
      const areas: string[] = [];
      for (let slot = 0; slot < tiles; slot += 1) {
        const area = slotGridArea(slot, tiles);
        expect(area, `tiles=${tiles} slot=${slot}`).toBeTypeOf('string');
        areas.push(area!);
      }
      expect(new Set(areas).size, `tiles=${tiles} has overlapping cells`).toBe(tiles);
    }
  });

  it('falls back to stylesheet auto-placement outside the table', () => {
    expect(slotGridArea(0, 10)).toBeUndefined();
    expect(slotGridArea(9, 9)).toBeUndefined();
    expect(slotGridArea(-1, 4)).toBeUndefined();
  });
});

const PRIMARY: MultiViewPrimary = {
  streamId: '11111111-2222-3333-4444-555555555555',
  platform: 'youtube',
  videoId: 'host-vid',
  channelHandle: null,
  channelDisplayName: 'Host',
  thumbnailUrl: null,
};

function liveCandidate(id: string, platformVideoId: string): LiveCandidate {
  return {
    id,
    platform: 'youtube',
    platformVideoId,
    title: 'collab',
    thumbnailUrl: null,
    concurrentViewers: 3,
    channel: {
      id: `ch-${id.slice(0, 8)}`,
      slug: `slug-${id.slice(0, 8)}`,
      displayName: 'Guest',
      avatarUrl: null,
      platformHandle: null,
    },
  };
}

describe('auto-enter tile resolution outside the live API cap', () => {
  const collaboratorId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const collaborator = liveCandidate(collaboratorId, 'guest-vid-outside-top-24');

  it('still materializes a secondary tile when the suggested collaborator is absent from /api/streams/live', () => {
    const slots = resolveActivatedStreamTiles(
      [collaboratorId],
      [collaborator],
      [],
      PRIMARY,
    );

    expect(slots).toHaveLength(1);
    expect(slots[0]?.item).toEqual({ kind: 'stream', candidateId: collaboratorId });
    expect(slots[0]?.candidate.platformVideoId).toBe('guest-vid-outside-top-24');
    expect(slots[0]?.candidate.channel.displayName).toBe('Guest');
  });

  it('does not mark a tile as mounted when the activate ID never resolves', () => {
    const slots = resolveActivatedStreamTiles(
      [collaboratorId],
      [],
      [liveCandidate('99999999-aaaa-bbbb-cccc-dddddddddddd', 'unrelated-top-live')],
      PRIMARY,
    );

    expect(slots).toHaveLength(0);
    expect(
      resolveSecondarySlots(
        [{ kind: 'stream', candidateId: collaboratorId }],
        new Map(),
      ),
    ).toEqual([]);
  });
});

describe('pasted link candidates', () => {
  it('builds embeddable candidates from link ids alone', () => {
    const video = linkToCandidate('link-yt-dQw4w9WgXcQ')!;
    expect(video).toMatchObject({
      isLink: true, platform: 'youtube', platformVideoId: 'dQw4w9WgXcQ',
      thumbnailUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg',
      channel: { displayName: 'YouTube', platformHandle: null },
    });
    // The embed's own labels replace the placeholders once reported.
    expect(linkToCandidate('link-yt-dQw4w9WgXcQ', { title: 'Song', author: 'Sora', isLive: true }))
      .toMatchObject({ title: 'Song', channel: { displayName: 'Sora' } });
    expect(linkToCandidate('link-tw-shibuyahal')).toMatchObject({
      platform: 'twitch', platformVideoId: 'shibuyahal',
      channel: { displayName: 'shibuyahal', platformHandle: 'shibuyahal' },
    });
    // A VOD has no login: it embeds by ID and offers no chat.
    expect(linkToCandidate('link-twv-2268512345')).toMatchObject({
      platform: 'twitch', platformVideoId: '2268512345', channel: { platformHandle: null },
    });
    expect(linkToCandidate('link-yt-bad')).toBeNull();
    expect(linkToCandidate('11111111-2222-3333-4444-555555555555')).toBeNull();
  });

  const roster = (id: string, platform: 'youtube' | 'twitch', videoId: string, handle: string | null): LiveCandidate => ({
    id, platform, platformVideoId: videoId, title: id, thumbnailUrl: null, concurrentViewers: 1,
    channel: { id, slug: id, displayName: id, avatarUrl: null, platformHandle: handle },
  });

  it('resolves a link to a stream we already list instead of a second tile', () => {
    const known = [
      linkToCandidate('link-yt-dQw4w9WgXcQ')!,
      roster('sora', 'youtube', 'dQw4w9WgXcQ', '@TokinoSora'),
      roster('hal', 'twitch', '318093847', 'ShibuyaHal'),
    ];
    expect(findLinkedCandidate({ platform: 'youtube', videoId: 'dQw4w9WgXcQ' }, known)?.id).toBe('sora');
    expect(findLinkedCandidate({ platform: 'twitch', channel: 'shibuyahal' }, known)?.id).toBe('hal');
    // A VOD ID is not a broadcast ID, even when the digits collide.
    expect(findLinkedCandidate({ platform: 'twitch', video: '318093847' }, known)).toBeUndefined();
    expect(findLinkedCandidate({ platform: 'twitch', channel: 'someone' }, known)).toBeUndefined();
  });

  it('keys playback by source so one channel is one tile, whichever ID names it', () => {
    const link = linkToCandidate('link-tw-shibuyahal')!;
    const hal = roster('hal', 'twitch', '318093847', 'ShibuyaHal');
    expect(samePlayback(link, hal)).toBe(true);
    expect(samePlayback(linkToCandidate('link-yt-dQw4w9WgXcQ')!, roster('sora', 'youtube', 'dQw4w9WgXcQ', null))).toBe(true);
    // All-digit login, VOD and a broadcast with the same digits are three sources.
    const login = linkToCandidate('link-tw-318093847')!;
    const vod = linkToCandidate('link-twv-318093847')!;
    expect(samePlayback(login, vod)).toBe(false);
    expect(samePlayback(vod, hal)).toBe(false);
    expect(samePlayback(login, hal)).toBe(false);
    // The tile opened first keeps its key; the later roster row is dropped.
    const byId = new Map([link, hal, login, vod].map((c) => [c.id, c]));
    const items = [link, hal, login, vod].map((c) => ({ kind: 'stream' as const, candidateId: c.id }));
    expect(dedupeSelection(items, byId).map((item) => item.candidateId))
      .toEqual(['link-tw-shibuyahal', 'link-tw-318093847', 'link-twv-318093847']);
    // Kinds are independent: the same channel may hold a screen and a chat.
    expect(dedupeSelection([items[0]!, { kind: 'chat', candidateId: 'hal' }], byId)).toHaveLength(2);
  });

  it('keys an ended Twitch primary as its VOD and a live one as its channel', () => {
    const base = {
      streamId: 'p', platform: 'twitch' as const, videoId: '2268512345', channelHandle: 'shibuyahal',
      channelDisplayName: 'Hal', thumbnailUrl: null,
    };
    const archive = primaryToCandidate({ ...base, status: 'ended' });
    const liveNow = primaryToCandidate({ ...base, status: 'live' });
    expect(archive.isArchive).toBe(true);
    expect(findLinkedCandidate({ platform: 'twitch', video: '2268512345' }, [archive])?.id).toBe('p');
    expect(findLinkedCandidate({ platform: 'twitch', channel: 'shibuyahal' }, [archive])).toBeUndefined();
    expect(samePlayback(archive, linkToCandidate('link-twv-2268512345')!)).toBe(true);
    expect(samePlayback(archive, linkToCandidate('link-tw-shibuyahal')!)).toBe(false);
    expect(findLinkedCandidate({ platform: 'twitch', channel: 'shibuyahal' }, [liveNow])?.id).toBe('p');
    expect(findLinkedCandidate({ platform: 'twitch', video: '2268512345' }, [liveNow])).toBeUndefined();
    // Equal digits across namespaces never make one source, identity key included.
    expect(samePlayback(archive, roster('live-db', 'twitch', '2268512345', 'other_channel'))).toBe(false);
    // Two database rows for one broadcast still collapse through the broadcast key.
    expect(samePlayback(roster('a', 'twitch', '318093847', null), roster('b', 'twitch', '318093847', null))).toBe(true);
  });

  it('gives a new kind the ID its source already uses, never renaming a selected tile', () => {
    const link = linkToCandidate('link-tw-shibuyahal')!;
    const hal = roster('hal', 'twitch', '318093847', 'ShibuyaHal');
    const other = roster('other', 'twitch', '1', 'other');
    const byId = new Map([link, hal, other].map((c) => [c.id, c]));
    const chat = { kind: 'chat' as const, candidateId: 'link-tw-shibuyahal' };
    expect(adoptSelectedAliases(
      [chat, { kind: 'stream', candidateId: 'hal' }, { kind: 'stream', candidateId: 'other' }], [chat], byId,
    )).toEqual([chat, { kind: 'stream', candidateId: 'link-tw-shibuyahal' }, { kind: 'stream', candidateId: 'other' }]);
    // Already-selected items keep their keys even if they are aliases.
    const mounted = { kind: 'stream' as const, candidateId: 'hal' };
    expect(adoptSelectedAliases([chat, mounted], [chat, mounted], byId)).toEqual([chat, mounted]);
    // Within one incoming batch (restore/activation) the earlier item owns the ID.
    expect(adoptSelectedAliases([chat, { kind: 'stream', candidateId: 'hal' }], [], byId))
      .toEqual([chat, { kind: 'stream', candidateId: 'link-tw-shibuyahal' }]);
  });
});

describe('guests on other members\' streams', () => {
  const guest = (streamId: string, hosts: [string, string][]) => ({
    streamId, platform: 'youtube' as const, platformVideoId: 'v' + streamId, title: 't', thumbnailUrl: null,
    status: 'live' as const, displayName: 'g' + streamId, avatarUrl: null, channelHandle: null,
    hosts: hosts.map(([id, name]) => ({ streamId: id, displayName: name })),
  });

  it('tags guests with the member streams they are on', () => {
    const out = guestCandidates([guest('x', [['h1', 'Beni'], ['h2', 'Uruha']])], 'host', []);
    expect(out).toHaveLength(1);
    expect(out[0]!.guestOf).toEqual(['Beni', 'Uruha']);
    expect(out[0]!.channel.slug).toBe('');
  });

  it("drops this stream's own guests, which the server prop already supplies", () => {
    expect(guestCandidates([guest('x', [['host', 'Me']]), guest('y', [['h1', 'Beni']])], 'host', ['y'])).toEqual([]);
  });
});

describe('saved layout freshness', () => {
  it('treats a layout as fresh for 12 hours, and unstamped layouts as stale', () => {
    const now = Date.parse('2026-09-30T12:00:00Z');
    expect(LAYOUT_RESTORE_MAX_AGE_MS).toBe(12 * 3600_000);
    expect(isLayoutFresh(now - LAYOUT_RESTORE_MAX_AGE_MS, now)).toBe(true);
    expect(isLayoutFresh(now - LAYOUT_RESTORE_MAX_AGE_MS - 1, now)).toBe(false);
    expect(isLayoutFresh(now + 60_000, now)).toBe(false);
    expect(isLayoutFresh(undefined, now)).toBe(false);
  });
});
