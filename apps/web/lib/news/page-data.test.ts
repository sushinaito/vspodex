import { describe, expect, it, vi } from 'vitest';
import { createNewsPageLoader, toItem, toRoster, type PageLoaderDeps } from './page-data';
import type { StoredNews } from './read';
import type { NewsRosterStore, RosterRow } from './roster-store';
import { createSnapshot } from './snapshot';
import { rosterKey } from './stream-links';
import { rosterMoments } from './roster-calendar';

const row = (slug: string): RosterRow => ({
  id: `ch-${slug}`, slug, displayName: slug, avatarUrl: null, accentColor: null, birthday: null, debutDate: null, aliases: null,
});
const stored = (id: string, patch: Partial<StoredNews> = {}): StoredNews => ({
  id, kind: 'merch', importance: 2, title: { en: id }, summary: { en: 's' }, members: ['sena'], startsAt: null, endsAt: null,
  imageUrl: null, streamRef: null, linkUrl: null, lastPostedAt: '2026-10-08T00:00:00Z', official: true,
  sources: [{ statusId: id.slice(2), handle: 'Vspo77', postedAt: '2026-10-08T00:00:00Z', official: true }],
  ...patch,
});
const store = (patch: Partial<NewsRosterStore> = {}): NewsRosterStore => ({
  calendar: async () => [], streams: async () => [], storedRefs: async () => [], ...patch,
});
const ids = (page: { stored: StoredNews[] }) => page.stored.map((s) => s.id);

describe('roster names', () => {
  // Production rows on 2026-10-09: reviewers append nicknames and readings to
  // aliases in sorted order, so the first alias is often a romaji handle, and
  // display names mix in English ("Met Channel / 小森めと", "【VSPO! EN】").
  // The page showed "nazuna" and "kokage"; expected: each member's Japanese name.
  const named = (slug: string, displayName: string, aliases: string[]) => ({ ...row(slug), displayName, aliases });
  it("uses the member's Japanese name, not the first alias", () => {
    const names = toRoster([
      named('kaga-nazuna', '花芽なずな / Nazuna Kaga', ['nazuna', 'かがなずな', 'なずな', 'なずぴ', '花芽なずな', '花芽なずな先輩']),
      named('tsumugi-kokage', '紡木こかげ', ['kokage', 'こかげ', 'つむぎこかげ', 'ともきせかげ', '紡木', '紡木こかげ', 'つむ']),
      named('asumi-sena', '空澄セナ -Asumi Sena-', ['Asumi', 'sena', 'Sena', 'あすみせな', 'セナ', '空澄', '空澄セナ']),
      named('komori-met', 'Met Channel / 小森めと ', ['小森めと', 'こもりめと', 'met', 'めと']),
      named('yumeno-akari', 'Akari ch.夢野あかり', ['夢野あかり', 'ゆめのあかり', 'akari']),
      named('arya-kuroha', 'Arya Kuroha 【VSPO! EN】', ['arya', '黒刃アリヤ', 'くろはありや']),
      named('riko-solari', 'Riko Solari【VSPO! EN】', ['riko', 'そらりりこ', 'ソラリリコ']),
      named('no-aliases', 'Someone', []),
    ]);
    expect(names.map((m) => [m.name.ja, m.name.en])).toEqual([
      ['花芽なずな', 'Kaga Nazuna'],
      ['紡木こかげ', 'Tsumugi Kokage'],
      ['空澄セナ', 'Asumi Sena'],
      ['小森めと', 'Komori Met'],
      ['夢野あかり', 'Yumeno Akari'],
      ['黒刃アリヤ', 'Arya Kuroha'],
      ['ソラリリコ', 'Riko Solari'],
      ['Someone', 'No Aliases'],
    ]);
  });
});

describe('the /events page loader', () => {
  it('keeps serving the last good page while the news database fails, and recovers after the cooldown', async () => {
    let fail = false;
    let feed = [stored('x-1')];
    const readFeed = vi.fn(async () => {
      if (fail) throw new Error('D1 unavailable');
      return feed;
    });
    const deps: PageLoaderDeps = { readFeed, loadRoster: async () => [row('sena')], store: () => store() };
    const get = createSnapshot(createNewsPageLoader(deps), 60_000, { retryMs: 10_000 });
    expect(ids(await get(new Date(0)))).toEqual(['x-1']);
    fail = true;
    feed = [stored('x-2')];
    expect(ids(await get(new Date(61_000)))).toEqual(['x-1']);
    fail = false;
    expect(ids(await get(new Date(65_000)))).toEqual(['x-1']);
    expect(readFeed).toHaveBeenCalledTimes(2);
    expect(ids(await get(new Date(71_500)))).toEqual(['x-2']);
  });

  it('treats a roster failure the same way instead of caching an empty calendar', async () => {
    let fail = false;
    const deps: PageLoaderDeps = {
      readFeed: async () => [stored('x-1')],
      loadRoster: async () => {
        if (fail) throw new Error('APP_DB unavailable');
        return [row('sena')];
      },
      store: () => store(),
    };
    const get = createSnapshot(createNewsPageLoader(deps), 60_000);
    expect((await get(new Date(0))).rows.map((r) => r.slug)).toEqual(['sena']);
    fail = true;
    expect((await get(new Date(61_000))).rows.map((r) => r.slug)).toEqual(['sena']);
  });

  it('keeps the previous stream links for items still on the page when only the link lookup fails', async () => {
    let fail = false;
    const deps: PageLoaderDeps = {
      readFeed: async () => [stored('x-1', { streamRef: 'youtube:aaaaaaaaaaa' })],
      loadRoster: async () => [row('sena')],
      store: () => store({
        storedRefs: async () => {
          if (fail) throw new Error('APP_DB unavailable');
          return [{ ref: 'youtube:aaaaaaaaaaa', slug: 'sena' }];
        },
      }),
    };
    const load = createNewsPageLoader(deps);
    const first = await load(new Date(0));
    expect(first.links).toEqual([['item:x-1', { href: '/watch/youtube/aaaaaaaaaaa', kind: 'watch' }]]);
    fail = true;
    expect((await load(new Date(61_000), first)).links).toEqual(first.links);
  });

  it('keeps a previous link through a failed lookup only for a tile whose link inputs are unchanged', async () => {
    const refs: Record<string, string> = { a: 'youtube:aaaaaaaaaaa', b: 'youtube:bbbbbbbbbbb', c: 'youtube:ccccccccccc', d: 'youtube:ddddddddddd', e: 'youtube:eeeeeeeeeee' };
    let feed = Object.entries(refs).map(([k, ref]) => stored(`x-${k}`, { streamRef: ref }));
    let fail = false;
    const deps: PageLoaderDeps = {
      readFeed: async () => feed,
      loadRoster: async () => [row('sena'), row('toto')],
      store: () => store({
        streams: async () => { if (fail) throw new Error('APP_DB unavailable'); return []; },
        storedRefs: async (asked) => {
          if (fail) throw new Error('APP_DB unavailable');
          return asked.map((ref) => ({ ref, slug: 'sena' }));
        },
      }),
    };
    const load = createNewsPageLoader(deps);
    const first = await load(new Date(0));
    expect(first.links.map(([key]) => key).sort()).toEqual(['item:x-a', 'item:x-b', 'item:x-c', 'item:x-d', 'item:x-e']);
    fail = true;
    feed = [
      stored('x-a', { streamRef: refs.a! }), // unchanged
      stored('x-b', { streamRef: 'youtube:zzzzzzzzzzz' }), // another reference
      stored('x-c', { streamRef: refs.c!, members: ['toto'] }), // another member
      stored('x-d', { streamRef: null }), // reference cleared
      stored('x-e', { streamRef: refs.e!, members: [] }), // members cleared
    ];
    expect((await load(new Date(61_000), first)).links).toEqual([['item:x-a', { href: '/watch/youtube/aaaaaaaaaaa', kind: 'watch' }]]);
  });

  it("never lets a failed reference lookup restore an old window link over a fresh window result", async () => {
    // An unchanged stream item: its own reference is not one we store, and the window lookup found stream A.
    const feed = [stored('x-s', { kind: 'stream', startsAt: '2026-10-09T11:00:00Z', streamRef: 'youtube:zzzzzzzzzzz' })];
    let window: string | null = 'streamAAAAA';
    let refsFail = false;
    const deps: PageLoaderDeps = {
      readFeed: async () => feed,
      loadRoster: async () => [row('sena')],
      store: () => store({
        streams: async (wants) => (window ? wants.map((w) => ({ key: w.key, platform: 'youtube' as const, videoId: window!, title: 't', status: 'ended' as const, anchor: '2026-10-09T11:00:00.000000Z' })) : []),
        storedRefs: async () => { if (refsFail) throw new Error('APP_DB unavailable'); return []; },
      }),
    };
    const load = createNewsPageLoader(deps);
    const first = await load(new Date(0));
    expect(new Map(first.links).get('item:x-s')?.href).toBe('/watch/youtube/streamAAAAA');
    refsFail = true;
    window = null; // the stream moved out of the window: the X post again
    expect(new Map((await load(new Date(61_000), first)).links).get('item:x-s')).toBeUndefined();
    window = 'streamBBBBB'; // another stream now matches: that one
    expect(new Map((await load(new Date(122_000), first)).links).get('item:x-s')?.href).toBe('/watch/youtube/streamBBBBB');
  });

  it('drops a cached window link to a stream the reference lookup now declines, and keeps other window matches', async () => {
    // Two unchanged stream items both name stream A; the window lookup matched A for one and B for the other.
    const feed = ['x-s', 'x-u'].map((id) => stored(id, { kind: 'stream', startsAt: '2026-10-09T11:00:00Z', streamRef: 'youtube:streamAAAAA' }));
    const windowFor: Record<string, string> = { 'item:x-s': 'streamAAAAA', 'item:x-u': 'streamBBBBB' };
    let streamsFail = false;
    let declined: { ref: string; slug: string }[] = [{ ref: 'youtube:streamAAAAA', slug: 'sena' }];
    let refsFail = false;
    const deps: PageLoaderDeps = {
      readFeed: async () => feed,
      loadRoster: async () => [row('sena'), row('toto')],
      store: () => store({
        streams: async (wants) => {
          if (streamsFail) throw new Error('APP_DB unavailable');
          return wants.map((w) => ({ key: w.key, platform: 'youtube' as const, videoId: windowFor[w.key]!, title: 't', status: 'ended' as const, anchor: '2026-10-09T11:00:00.000000Z' }));
        },
        storedRefs: async () => { if (refsFail) throw new Error('APP_DB unavailable'); return declined; },
      }),
    };
    const load = createNewsPageLoader(deps);
    const href = (page: { links: [string, { href: string }][] }, key: string) => new Map(page.links).get(key)?.href;
    for (const decline of [[], [{ ref: 'youtube:streamAAAAA', slug: 'toto' }]]) {
      streamsFail = false;
      refsFail = false;
      declined = [{ ref: 'youtube:streamAAAAA', slug: 'sena' }];
      const warm = await load(new Date(0));
      expect([href(warm, 'item:x-s'), href(warm, 'item:x-u')]).toEqual(['/watch/youtube/streamAAAAA', '/watch/youtube/streamAAAAA']);
      // Only the window lookup fails; the reference lookup now says A is absent, or on another member's channel.
      streamsFail = true;
      declined = decline;
      const next = await load(new Date(61_000), warm);
      expect([href(next, 'item:x-s'), href(next, 'item:x-u')]).toEqual([undefined, '/watch/youtube/streamBBBBB']);
      expect(new Map(next.windowLinks).has('item:x-s')).toBe(false);
      expect(new Map(next.refLinks).size).toBe(0);
      // Both fail next time: A must not come back from either saved map.
      refsFail = true;
      const after = await load(new Date(122_000), next);
      expect([href(after, 'item:x-s'), href(after, 'item:x-u')]).toEqual([undefined, '/watch/youtube/streamBBBBB']);
    }
  });

  it('keeps the results of a lookup that worked when only the other one fails', async () => {
    const now = new Date('2026-10-08T12:00:00Z');
    const toto = { ...row('toto'), birthday: '10-10' };
    const deps: PageLoaderDeps = {
      readFeed: async () => [stored('x-1', { streamRef: 'youtube:aaaaaaaaaaa' })],
      loadRoster: async () => [toto],
      store: () => store({
        streams: async (wants) => wants.map((w) => ({ key: w.key, platform: 'youtube' as const, videoId: 'bdaybdaybda', title: '【誕生日】生誕祭', status: 'ended' as const, anchor: '2026-10-10T11:00:00.000000Z' })),
        storedRefs: async () => { throw new Error('APP_DB unavailable'); },
      }),
    };
    const page = await createNewsPageLoader(deps)(now);
    const [moment] = rosterMoments([{ slug: 'toto', name: { ja: 'toto', en: 'Toto' }, color: null, avatar: null, birthday: '10-10', debutDate: null }], now);
    expect(new Map(page.links).get(rosterKey(moment!))).toEqual({ href: '/watch/youtube/bdaybdaybda', kind: 'watch' });
  });

  it('looks up every distinct stream reference on the page, not only the first 60', async () => {
    const feed = Array.from({ length: 70 }, (_, i) => stored(`x-${100 + i}`, { streamRef: `youtube:vid${String(i).padStart(8, '0')}` }));
    feed.push(stored('x-999', { streamRef: 'youtube:vid00000000' }));
    const storedRefs = vi.fn(async (refs: string[]) => refs.filter((r) => r === 'youtube:vid00000069').map((ref) => ({ ref, slug: 'sena' })));
    const deps: PageLoaderDeps = { readFeed: async () => feed, loadRoster: async () => [row('sena')], store: () => store({ storedRefs }) };
    const page = await createNewsPageLoader(deps)(new Date(0));
    expect(storedRefs.mock.calls[0]![0]).toHaveLength(70);
    expect(new Map(page.links).get('item:x-169')).toEqual({ href: '/watch/youtube/vid00000069', kind: 'watch' });
  });

  // Review round 1 (#1459): a dated link-out announcement took an unrelated same-member stream in its window
  // as its /watch link, and a failed refresh could bring a cached window link back.
  it('gives a dated link-out stream item no window link, fresh or reused after a failed lookup', async () => {
    const refs = ['twitcasting:toto_kogara', 'niconico:lv348123456', 'twitch-channel:toto_kogara'];
    const feed = refs.map((ref, i) => stored(`x-${i}`, { kind: 'stream', startsAt: '2026-10-09T12:00:00Z', streamRef: ref }));
    let fail = false;
    const streams = vi.fn(async (wants: { key: string }[]) => {
      if (fail) throw new Error('APP_DB unavailable');
      return wants.map((w) => ({ key: w.key, platform: 'youtube' as const, videoId: 'aaaaaaaaaaa', title: 't', status: 'ended' as const, anchor: '2026-10-09T11:30:00.000000Z' }));
    });
    const deps: PageLoaderDeps = { readFeed: async () => feed, loadRoster: async () => [row('sena')], store: () => store({ streams }) };
    const load = createNewsPageLoader(deps);
    const first = await load(new Date(0));
    expect(first.links).toEqual([]);
    // A cached result from before this rule (or any other path) never comes back on a failed refresh.
    fail = true;
    const stale = { ...first, windowLinks: feed.map((s): [string, { href: string; kind: 'watch' }] => [`item:${s.id}`, { href: '/watch/youtube/aaaaaaaaaaa', kind: 'watch' }]) };
    expect((await load(new Date(61_000), stale)).links).toEqual([]);
  });

  // Failure modes: a link-out stream (TwitCasting, niconico, a Twitch channel) is looked up as a
  // stored stream, or becomes a watch-page link; its official page link is lost on the way to the tile.
  it('asks the stream store only about streams VspoDex plays, and never turns a link-out into a watch link', async () => {
    const feed = [
      stored('x-1', { streamRef: 'twitcasting:uruha_ichinose', linkUrl: 'https://vspo.zaiko.io/e/tachibanahinano-p' }),
      stored('x-2', { streamRef: 'niconico:lv348123456' }),
      stored('x-3', { streamRef: 'twitch-channel:kagasumire' }),
      stored('x-4', { streamRef: 'youtube:aaaaaaaaaaa' }),
    ];
    const storedRefs = vi.fn(async (refs: string[]) => refs.map((ref) => ({ ref, slug: 'sena' })));
    const deps: PageLoaderDeps = { readFeed: async () => feed, loadRoster: async () => [row('sena')], store: () => store({ storedRefs }) };
    const page = await createNewsPageLoader(deps)(new Date(0));
    expect(storedRefs.mock.calls).toEqual([[['youtube:aaaaaaaaaaa']]]);
    expect(page.links).toEqual([['item:x-4', { href: '/watch/youtube/aaaaaaaaaaa', kind: 'watch' }]]);
    const bySlug = new Map(toRoster([row('sena')]).map((m) => [m.slug, m]));
    expect(toItem(page.stored[0]!, bySlug, 'en')).toMatchObject({ streamRef: 'twitcasting:uruha_ichinose', linkUrl: 'https://vspo.zaiko.io/e/tachibanahinano-p' });
  });
});
