import { describe, expect, it } from 'vitest';
import { parsePublish, snowflakeTime, type PublishRoster } from './publish';

const now = new Date('2026-10-08T13:00:00Z');
const roster: PublishRoster = [
  { slug: 'yakumo-beni', names: ['八雲べに', 'Yakumo Beni', 'べに'], xHandles: ['beni_yakumo', '896_beni'] },
  { slug: 'kaga-sumire', names: ['花芽すみれ', 'Kaga Sumire'], xHandles: ['sumire_kaga'] },
];
const ctx = { now, roster };
// Real posts from the 2026-10-08 dry run (IDs carry their creation time).
const BENI = 'https://x.com/Vspo77/status/2106300724980408707'; // 2026-10-03
const BENI_OWN = 'https://twitter.com/beni_yakumo/status/2103353967501791699?s=20'; // 2026-09-25
const XROSS = 'https://x.com/Xross_Stars/status/2107757840760738134'; // 2026-10-07

const valid = {
  kind: 'merch',
  importance: 2,
  title: { ja: '八雲べに 誕生日記念グッズ 受注販売', en: 'Beni Yakumo birthday merch pre-orders' },
  summary: { en: 'Orders run until Oct 9, 23:59 JST.' },
  members: ['八雲べに'],
  starts_at: null,
  ends_at: '2026-10-09T23:59:00+09:00',
  sources: [{ url: BENI }, BENI_OWN],
  image_url: 'https://pbs.twimg.com/media/HTDyQG6acAAY12k.jpg',
};

describe('snowflakeTime', () => {
  it('decodes the creation time an X post ID carries', () => {
    expect(snowflakeTime('2106300724980408707')).toBe('2026-10-03T08:30:00Z');
  });
});

describe('parsePublish', () => {
  it('normalizes a valid item: UTC dates, roster slugs, canonical sources oldest first', () => {
    const result = parsePublish(valid, ctx);
    expect(result).toEqual({
      ok: true,
      value: {
        id: 'x-2103353967501791699',
        kind: 'merch',
        importance: 2,
        title: valid.title,
        summary: valid.summary,
        members: ['yakumo-beni'],
        unknownMembers: [],
        startsAt: null,
        endsAt: '2026-10-09T14:59:00Z',
        imageUrl: 'https://pbs.twimg.com/media/HTDyQG6acAAY12k.jpg',
        imageFrom: null,
        streamRef: null,
        linkUrl: null,
        clear: [],
        sources: [
          { statusId: '2103353967501791699', handle: 'beni_yakumo', postedAt: '2026-09-25T05:20:38Z', official: true },
          { statusId: '2106300724980408707', handle: 'Vspo77', postedAt: '2026-10-03T08:30:00Z', official: true },
        ],
      },
    });
  });

  it('resolves members by slug, Japanese, English or alias and reports unknown names without inventing them', () => {
    const result = parsePublish({ ...valid, members: ['kaga-sumire', 'yakumo beni', 'べに', 'Nobody Here'] }, ctx);
    expect(result.ok && result.value.members).toEqual(['kaga-sumire', 'yakumo-beni']);
    expect(result.ok && result.value.unknownMembers).toEqual(['Nobody Here']);
  });

  it('marks third-party posts unofficial and refuses importance 3 without an official source', () => {
    const result = parsePublish({ ...valid, importance: 3, sources: [XROSS] }, ctx);
    expect(result).toEqual({ ok: false, errors: ['importance 3 needs an official VSPO or member source'] });
    const ok = parsePublish({ ...valid, sources: [XROSS] }, ctx);
    expect(ok.ok && ok.value.sources).toEqual([
      { statusId: '2107757840760738134', handle: 'Xross_Stars', postedAt: '2026-10-07T09:00:04Z', official: false },
    ]);
  });

  it.each([
    [{ sources: ['https://example.com/Vspo77/status/2106300724980408707'] }, 'sources[0]: not an X post URL'],
    [{ sources: ['https://x.com/Vspo77'] }, 'sources[0]: not an X post URL'],
    [{ sources: [] }, 'sources: 1 to 4 X posts'],
    [{ sources: ['https://x.com/Vspo77/status/1846000000000000000'] }, 'sources[0]: post is older than 400 days'],
    [{ title: { ja: '<b>速報</b>' } }, 'title.ja: plain text only (no HTML or links)'],
    [{ summary: { en: 'Order at https://shop.example now' } }, 'summary.en: plain text only (no HTML or links)'],
    [{ title: { en: 'x'.repeat(81) } }, 'title.en: at most 80 characters'],
    [{ title: { 'zh-Hans': '只有简体' } }, 'title: needs ja or en'],
    [{ ends_at: '2026-10-09' }, 'ends_at: ISO 8601 with a time and offset'],
    // Date.parse rolls these over to a later real date; the validator must not.
    [{ ends_at: '2026-02-30T00:00:00+09:00' }, 'ends_at: not a real date and time'],
    [{ starts_at: '2026-10-10T24:00:00+09:00' }, 'starts_at: not a real date and time'],
    [{ starts_at: '2026-11-31T10:00Z' }, 'starts_at: not a real date and time'],
    [{ ends_at: '2026-10-10T10:00:00+15:00' }, 'ends_at: not a real date and time'],
    [{ starts_at: '2026-10-10T00:00:00+09:00', ends_at: '2026-10-09T00:00:00+09:00' }, 'ends_at: before starts_at'],
    [{ starts_at: '2028-01-01T00:00:00Z' }, 'starts_at: out of range'],
    [{ image_url: 'https://evil.example/a.jpg' }, 'image_url: pbs.twimg.com media only'],
    [{ kind: 'rumour' }, 'kind: invalid'],
  ])('rejects %j', (patch, error) => {
    const result = parsePublish({ ...valid, ...patch }, ctx);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors).toContain(error);
  });

  it.each([
    ['https://www.youtube.com/watch?v=qmNvXrykAJs&t=10', 'youtube:qmNvXrykAJs'],
    ['https://youtu.be/qmNvXrykAJs', 'youtube:qmNvXrykAJs'],
    ['https://youtube.com/live/qmNvXrykAJs?si=abc', 'youtube:qmNvXrykAJs'],
    ['https://www.twitch.tv/videos/2581234567', 'twitch:2581234567'],
  ])('turns the stream URL %s into %s', (url, ref) => {
    const result = parsePublish({ ...valid, stream_url: url }, ctx);
    expect(result.ok && result.value.streamRef).toBe(ref);
  });

  // Streams announced on sites VspoDex does not play (Grok survey 2026-10-09: TwitCasting casts,
  // #ぶいすぽ激ロー on niconico, a Twitch channel before its VOD exists). The page only links out to them.
  it.each([
    ['https://twitcasting.tv/uruha_ichinose', 'twitcasting:uruha_ichinose'],
    ['https://twitcasting.tv/Runa_shinomiya/', 'twitcasting:Runa_shinomiya'],
    ['https://twitcasting.tv/c:vspo_test?ref=x', 'twitcasting:c:vspo_test'],
    ['https://twitcasting.tv/uruha_ichinose/movie/812345678', 'twitcasting:uruha_ichinose/movie/812345678'],
    ['https://live.nicovideo.jp/watch/lv348123456', 'niconico:lv348123456'],
    ['https://sp.live.nicovideo.jp/watch/lv348123456?ref=sharetw', 'niconico:lv348123456'],
    ['https://nico.ms/lv348123456', 'niconico:lv348123456'],
    ['https://www.twitch.tv/KagaSumire', 'twitch-channel:kagasumire'],
    ['https://twitch.tv/kagasumire/?sr=a', 'twitch-channel:kagasumire'],
    // Older Twitch logins can be shorter than today's four-character minimum (review round 1, #1459).
    ['https://www.twitch.tv/xQc', 'twitch-channel:xqc'],
  ])('turns the link-out stream URL %s into %s', (url, ref) => {
    const result = parsePublish({ ...valid, stream_url: url }, ctx);
    expect(result.ok && result.value.streamRef).toBe(ref);
  });

  it('refuses a stream URL that is not one YouTube or Twitch video, Twitch channel, TwitCasting or niconico live', () => {
    for (const url of [
      'https://www.youtube.com/@VSPO',
      'https://example.com/watch?v=qmNvXrykAJs',
      // Twitch pages that are not a channel, and a channel's sub-pages.
      'https://www.twitch.tv/directory',
      'https://www.twitch.tv/videos',
      'https://www.twitch.tv/settings',
      'https://www.twitch.tv/redeem',
      'https://www.twitch.tv/activate',
      'https://www.twitch.tv/p',
      'https://www.twitch.tv/creatorcamp',
      'https://www.twitch.tv/following',
      'https://www.twitch.tv/kagasumire/about',
      'https://www.twitch.tv/_underscore',
      `https://www.twitch.tv/${'a'.repeat(26)}`,
      'http://www.twitch.tv/kagasumire',
      'https://clips.twitch.tv/SomeClip',
      // TwitCasting pages other than a caster or one of their movies.
      'https://twitcasting.tv/',
      'https://twitcasting.tv/indexpopular.php',
      'https://twitcasting.tv/uruha_ichinose/archive',
      'https://twitcasting.tv/uruha_ichinose/movie/abc',
      'https://twitcasting.tv.example.com/uruha_ichinose',
      'https://user@twitcasting.tv/uruha_ichinose',
      // niconico pages other than a live broadcast.
      'https://www.nicovideo.jp/watch/sm9',
      'https://live.nicovideo.jp/watch/co12345',
      'https://live.nicovideo.jp/watch/lv',
      'javascript:alert(1)',
    ]) {
      const result = parsePublish({ ...valid, stream_url: url }, ctx);
      expect(!result.ok && result.errors, url).toContain('stream_url: one YouTube or Twitch video, Twitch channel, TwitCasting or niconico live URL');
    }
  });

  it('accepts a post older than 30 days so an item that already cites it can be updated; the writer refuses new old posts', () => {
    const old = 'https://x.com/Vspo77/status/' + String((BigInt(Date.parse('2026-08-01T00:00:00Z')) - 1288834974657n) << 22n);
    const result = parsePublish({ ...valid, sources: [old, BENI] }, ctx);
    expect(result.ok && result.value.sources.map((s) => s.postedAt)).toEqual(['2026-08-01T00:00:00Z', '2026-10-03T08:30:00Z']);
  });

  it('takes explicit clears, separate from omitted fields, and refuses a clear that also sends a value', () => {
    const result = parsePublish({ ...valid, image_url: undefined, ends_at: undefined, clear: ['image_url', 'stream_url', 'ends_at', 'members'], members: [] }, ctx);
    expect(result.ok && result.value.clear).toEqual(['ends_at', 'image_url', 'members', 'stream_url']);
    const both = parsePublish({ ...valid, clear: ['image_url'] }, ctx);
    expect(!both.ok && both.errors).toContain('clear: image_url also has a value');
    expect(parsePublish({ ...valid, clear: ['title'] }, ctx).ok).toBe(false);
  });

  it('takes an official store, event or ticket page the post links to, without its query or fragment, and nothing else', () => {
    const store = 'https://store.vspo.jp/en/products/vspo-look-clip-kaigidesu-tee';
    const linked = (link_url: unknown) => parsePublish({ ...valid, link_url }, ctx);
    expect(linked(`${store}?variant=1&utm_source=x#top`)).toMatchObject({ ok: true, value: { linkUrl: store } });
    // Event details and tickets (Grok survey 2026-10-09: at least 44 offline-event posts).
    expect(linked('https://event.vspo.jp/vspo-festival-2025/?utm_source=x')).toMatchObject({ ok: true, value: { linkUrl: 'https://event.vspo.jp/vspo-festival-2025/' } });
    expect(linked('https://vspo.zaiko.io/e/tachibanahinano-p#tickets')).toMatchObject({ ok: true, value: { linkUrl: 'https://vspo.zaiko.io/e/tachibanahinano-p' } });
    expect(linked('https://vspo.zaiko.io/ja/item/372411')).toMatchObject({ ok: true, value: { linkUrl: 'https://vspo.zaiko.io/ja/item/372411' } });
    expect(linked(null)).toMatchObject({ ok: true, value: { linkUrl: null } });
    for (const bad of [
      'http://store.vspo.jp/en/products/vspo-look-clip-kaigidesu-tee',
      'http://event.vspo.jp/vspo-festival-2025/',
      'https://vspo.jp/news/',
      'https://store.vspo.jp.example.com/products/x',
      'https://event.vspo.jp.example.com/x',
      'https://evil-vspo.zaiko.io/e/x',
      'https://l-tike.zaiko.io/e/vspofestival2025',
      'https://zaiko.io/event/1',
      'https://user@store.vspo.jp/products/x',
      'https://user@vspo.zaiko.io/e/x',
      'https://store.vspo.jp:8443/products/x',
      'https://event.vspo.jp:443/x',
      'https://store.vspo.jp/products/<x>',
      'https://event.vspo.jp',
      'javascript:alert(1)',
    ]) expect(linked(bad), bad).toEqual({ ok: false, errors: ['link_url: a store.vspo.jp, event.vspo.jp or vspo.zaiko.io page only'] });
    const cleared = parsePublish({ ...valid, clear: ['link_url'] }, ctx);
    expect(cleared.ok && cleared.value.clear).toEqual(['link_url']);
    expect(parsePublish({ ...valid, link_url: store, clear: ['link_url'] }, ctx)).toEqual({ ok: false, errors: ['clear: link_url also has a value'] });
  });

  it('takes image_from, the X post a related picture comes from, and refuses anything else', () => {
    const related = parsePublish({ ...valid, image_url: null, image_from: 'https://twitter.com/GALLERIA_GM/status/2100000000000000000?s=20' }, ctx);
    expect(related.ok && related.value.imageFrom).toEqual({ statusId: '2100000000000000000', handle: 'GALLERIA_GM' });
    const plain = parsePublish(valid, ctx);
    expect(plain.ok && plain.value.imageFrom).toBeNull();
    const bad = parsePublish({ ...valid, image_from: 'https://example.com/a.jpg' }, ctx);
    expect(!bad.ok && bad.errors).toContain('image_from: not an X post URL');
    const future = parsePublish({ ...valid, image_from: 'https://x.com/a/status/2999999999999999999' }, ctx);
    expect(!future.ok && future.errors).toContain('image_from: post time is in the future');
    const cleared = parsePublish({ ...valid, image_url: null, image_from: XROSS, clear: ['image_url'] }, ctx);
    expect(!cleared.ok && cleared.errors).toContain('clear: image_url also has a value');
  });

  it('rejects unknown fields and locales', () => {
    expect(parsePublish({ ...valid, html: '<script>' }, ctx).ok).toBe(false);
    expect(parsePublish({ ...valid, title: { ...valid.title, ko: '...' } }, ctx).ok).toBe(false);
  });

  it('drops duplicate sources and keeps at most four', () => {
    const result = parsePublish({ ...valid, sources: [BENI, BENI, `${BENI}?s=20`] }, ctx);
    expect(result.ok && result.value.sources.map((s) => s.statusId)).toEqual(['2106300724980408707']);
  });

  it('collapses whitespace and strips control characters', () => {
    const result = parsePublish({ ...valid, title: { en: '  Beni\u0007  birthday\nmerch ' } }, ctx);
    expect(result.ok && result.value.title).toEqual({ en: 'Beni birthday merch' });
  });
});
