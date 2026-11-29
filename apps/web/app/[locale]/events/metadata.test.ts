import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NewsItem } from '@/lib/news/model';
import { translate } from '@/lib/i18n';

// Failure modes documented before implementation:
// 1. /events omitted alternates, openGraph, and twitter metadata, so search
//    engines only indexed zh-Hant and social unfurlers inherited root copy.
// 2. /events lacked Event / ItemList JSON-LD built from already-loaded items
//    (zero extra DB queries); invalid dates or unescaped `<` must never leak.
// 3. (review of #1674) Every dated news item became an `Event`: merch
//    pre-orders, online brand tie-ups (`collab`), campaigns, game releases,
//    milestones and announcements. Google's event guidelines forbid marking up
//    sales and promotions as events. Only dated happenings may be events:
//    `stream` items and in-person `event` items.
// 4. Every item claimed a `VirtualLocation`, even an in-person venue event,
//    with the official store/ticket page as its "online location", and no
//    `eventAttendanceMode`. An item is an online event only when it names the
//    stream people watch (its stream reference); without one there is no
//    location we can state, and Google requires a location, so it is skipped.
// 5. Each event's `url` pointed at `#item-<id>`, an anchor /events never
//    renders. It must be a real https page: the official page, else the stream.

const reads = vi.hoisted(() => ({ getNewsPageData: vi.fn() }));
vi.mock('@/lib/news/server', () => ({ getNewsPageData: reads.getNewsPageData }));
vi.mock('./_design-feed', () => ({ FeedDesign: 'FeedDesign' }));
vi.mock('@/components/console/page-shell', () => ({ ConsolePageShell: 'ConsolePageShell' }));

import EventsPage, { generateMetadata } from './page';
import { buildEventsJsonLd } from '@/lib/news/json-ld';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function sampleItem(overrides: Partial<NewsItem> = {}): NewsItem {
  return {
    id: 'evt-1',
    kind: 'stream',
    importance: 3,
    title: { ja: '3D お披露目配信', 'zh-Hant': '3D 披露直播', en: '3D debut stream' },
    summary: { ja: '新衣装と 3D のお披露目', 'zh-Hant': '新服裝與 3D 披露', en: 'New outfit and 3D reveal' },
    members: [{ slug: 'kaga-sumire', name: '花芽すみれ', avatar: null, color: '#b59ae8' }],
    startsAt: '2026-12-01T10:00:00Z',
    endsAt: '2026-12-01T12:00:00Z',
    sources: [{ url: 'https://x.com/Vspo77/status/123', handle: 'Vspo77', postedAt: '2026-11-20T09:00:00Z', official: true }],
    imageUrl: 'https://pbs.twimg.com/media/example.jpg',
    streamRef: 'youtube:abcdefghijk',
    linkUrl: null,
    ...overrides,
  };
}

describe('/events multilingual SEO metadata', () => {
  it.each(['zh-Hant', 'ja', 'en'] as const)(
    'emits self-canonical alternates, localized OpenGraph, and Twitter card for %s',
    async (locale) => {
      const metadata = await generateMetadata({ params: Promise.resolve({ locale }) });
      const title = translate(locale, 'news.title');
      const description = translate(locale, 'news.description');
      const fullTitle = `${title} ｜ VspoDex`;

      expect(metadata.title).toBe(title);
      expect(metadata.description).toBe(description);
      expect(metadata.alternates).toEqual({
        canonical: `/${locale}/events`,
        languages: {
          'zh-Hant': '/zh-Hant/events',
          ja: '/ja/events',
          en: '/en/events',
          'x-default': '/events',
        },
      });
      expect(metadata.openGraph).toMatchObject({
        title: fullTitle,
        description,
        url: `/${locale}/events`,
        type: 'website',
        images: [expect.objectContaining({ url: `/brand/og-${locale}.png`, width: 1200, height: 630 })],
      });
      expect(metadata.twitter).toEqual({
        card: 'summary_large_image',
        title: fullTitle,
        description,
        images: [`/brand/og-${locale}.png`],
      });
    },
  );

  it('does not publish zh-Hans hreflang and falls back to static zh-Hant OG PNG', async () => {
    const metadata = await generateMetadata({ params: Promise.resolve({ locale: 'zh-Hans' }) });
    expect(metadata.alternates).toEqual({ canonical: '/events' });
    expect(metadata.openGraph).toMatchObject({
      url: '/events',
      images: [expect.objectContaining({ url: '/brand/og-zh-Hant.png' })],
    });
    expect(metadata.twitter).toMatchObject({
      card: 'summary_large_image',
      images: ['/brand/og-zh-Hant.png'],
    });
  });
});

describe('/events ItemList + Event JSON-LD', () => {
  const PAGE = 'https://www.vspodex.app/ja/events';
  type Element = { '@type': string; position: number; item: Record<string, unknown> };
  const events = (jsonLd: Record<string, unknown> | null) =>
    ((jsonLd?.itemListElement ?? []) as Element[]).map((element) => element.item);

  it('builds an ItemList of online Events from already-loaded stream items', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://www.vspodex.app');
    const undated = sampleItem({ id: 'undated', startsAt: null, endsAt: null });
    const badDate = sampleItem({ id: 'bad-date', startsAt: 'not-a-date', endsAt: null });
    const xssItem = sampleItem({
      id: 'xss',
      title: { ja: '</script><script>alert(1)</script>', 'zh-Hant': '安全測試', en: 'Safe' },
      startsAt: '2026-12-05T11:00:00Z',
      endsAt: '2026-12-04T11:00:00Z', // end before start should be omitted
      imageUrl: 'javascript:alert(1)', // non-https image must be omitted
    });

    const jsonLd = buildEventsJsonLd([sampleItem(), undated, badDate, xssItem], 'ja', PAGE);
    expect(jsonLd).not.toBeNull();
    expect(jsonLd?.['@context']).toBe('https://schema.org');
    expect(jsonLd?.['@type']).toBe('ItemList');
    expect(jsonLd?.url).toBe(PAGE);
    expect(jsonLd?.inLanguage).toBe('ja');

    const elements = jsonLd?.itemListElement as Element[];
    expect(elements).toHaveLength(2);
    expect(elements[0]?.position).toBe(1);
    expect(elements[0]?.item).toEqual({
      '@type': 'Event',
      name: '3D お披露目配信',
      description: '新衣装と 3D のお披露目',
      startDate: '2026-12-01T10:00:00Z',
      endDate: '2026-12-01T12:00:00Z',
      eventStatus: 'https://schema.org/EventScheduled',
      eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
      url: 'https://www.youtube.com/watch?v=abcdefghijk',
      location: { '@type': 'VirtualLocation', url: 'https://www.youtube.com/watch?v=abcdefghijk' },
      image: 'https://pbs.twimg.com/media/example.jpg',
      performer: [{ '@type': 'Person', name: '花芽すみれ', url: 'https://www.vspodex.app/ja/channel/kaga-sumire' }],
    });
    // End date before start date and non-https image are omitted.
    expect(elements[1]?.item.endDate).toBeUndefined();
    expect(elements[1]?.item.image).toBeUndefined();
  });

  it('marks up only dated happenings: stream and event kinds, never sales, tie-ups or announcements', () => {
    const kinds = ['event', 'collab', 'merch', 'campaign', 'stream', 'game', 'announcement', 'milestone'] as const;
    const jsonLd = buildEventsJsonLd(kinds.map((kind) => sampleItem({ id: kind, kind, title: { ja: kind } })), 'ja', PAGE);
    expect(events(jsonLd).map((event) => event.name)).toEqual(['event', 'stream']);
  });

  it('skips items with no stream to watch, including in-person events with only a store or ticket page', () => {
    const jsonLd = buildEventsJsonLd([
      sampleItem({ id: 'venue', kind: 'event', streamRef: null, linkUrl: 'https://vspo.zaiko.io/item/123' }),
      sampleItem({ id: 'no-ref', streamRef: null }),
      sampleItem({ id: 'junk-ref', streamRef: 'javascript:alert(1)' }),
      sampleItem({ id: 'bad-youtube', streamRef: 'youtube:not-an-id' }),
    ], 'ja', PAGE);
    expect(jsonLd).toBeNull();
  });

  it('builds the online location from each stream reference on its platform', () => {
    const jsonLd = buildEventsJsonLd([
      sampleItem({ id: 'yt', title: { ja: 'yt' }, streamRef: 'youtube:abcdefghijk' }),
      sampleItem({ id: 'tw', title: { ja: 'tw' }, streamRef: 'twitch:2600000000' }),
      sampleItem({ id: 'cas', title: { ja: 'cas' }, streamRef: 'twitcasting:c:vspo_cast/movie/123' }),
      sampleItem({ id: 'nico', title: { ja: 'nico' }, streamRef: 'niconico:lv345678' }),
      sampleItem({ id: 'chan', title: { ja: 'chan' }, kind: 'event', streamRef: 'twitch-channel:vspo_official' }),
    ], 'ja', PAGE);
    expect(events(jsonLd).map((event) => [event.name, (event.location as { url: string }).url, event.eventAttendanceMode])).toEqual([
      ['yt', 'https://www.youtube.com/watch?v=abcdefghijk', 'https://schema.org/OnlineEventAttendanceMode'],
      ['tw', 'https://www.twitch.tv/videos/2600000000', 'https://schema.org/OnlineEventAttendanceMode'],
      ['cas', 'https://twitcasting.tv/c:vspo_cast/movie/123', 'https://schema.org/OnlineEventAttendanceMode'],
      ['nico', 'https://live.nicovideo.jp/watch/lv345678', 'https://schema.org/OnlineEventAttendanceMode'],
      ['chan', 'https://www.twitch.tv/vspo_official', 'https://schema.org/OnlineEventAttendanceMode'],
    ]);
  });

  it('links each event to a real page, never an anchor /events does not render', () => {
    const jsonLd = buildEventsJsonLd([
      sampleItem({ id: 'with-page', title: { ja: 'page' }, kind: 'event', linkUrl: 'https://event.vspo.jp/fes2026?utm=x' }),
      sampleItem({ id: 'not-official', title: { ja: 'other' }, linkUrl: 'https://vspo.jp/fes' }),
      sampleItem({ id: 'stream-only', title: { ja: 'stream' }, linkUrl: null }),
    ], 'ja', PAGE);
    const urls = events(jsonLd).map((event) => event.url);
    expect(urls).toEqual([
      'https://event.vspo.jp/fes2026',
      'https://www.youtube.com/watch?v=abcdefghijk',
      'https://www.youtube.com/watch?v=abcdefghijk',
    ]);
    expect(JSON.stringify(jsonLd)).not.toContain('#item-');
  });

  it('emits only real ISO 8601 calendar dates (Pro review round 1)', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://www.vspodex.app');
    const jsonLd = buildEventsJsonLd(
      [
        // Date.parse() rolls Feb 30 over to Mar 2 and accepts US-style dates; neither is ISO.
        sampleItem({ id: 'feb-30', startsAt: '2026-02-30T10:00:00Z' }),
        sampleItem({ id: 'us-style', startsAt: '12/01/2026' }),
        sampleItem({ id: 'no-zone', startsAt: '2026-12-01T10:00:00' }),
        sampleItem({ id: 'bad-end', startsAt: '2026-12-02T10:00:00Z', endsAt: '2026-12-32T10:00:00Z' }),
        sampleItem({ id: 'date-only', startsAt: '2026-12-03', endsAt: '2026-12-04' }),
        sampleItem({ id: 'offset', startsAt: ' 2026-12-05T19:00:00+09:00 ', endsAt: null }),
      ],
      'ja',
      PAGE,
    );
    const events = (jsonLd?.itemListElement as Array<{ item: Record<string, unknown> }>).map((e) => e.item);
    expect(events.map((e) => [e.startDate, e.endDate])).toEqual([
      ['2026-12-02T10:00:00Z', undefined],
      ['2026-12-03', '2026-12-04'],
      ['2026-12-05T19:00:00+09:00', undefined],
    ]);
  });

  it('caps ItemList at 20 events and returns null when no dated items exist', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://www.vspodex.app');
    expect(buildEventsJsonLd([sampleItem({ startsAt: null })], 'en', 'https://www.vspodex.app/en/events')).toBeNull();

    const many = Array.from({ length: 30 }, (_, i) =>
      sampleItem({ id: `evt-${i}`, startsAt: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T10:00:00Z` }),
    );
    const jsonLd = buildEventsJsonLd(many, 'en', 'https://www.vspodex.app/en/events');
    expect((jsonLd?.itemListElement as unknown[]).length).toBe(20);
  });

  it('renders the escaped JSON-LD script inside the page shell, after the feed, from the single data load', async () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://www.vspodex.app');
    reads.getNewsPageData.mockResolvedValue({
      items: [sampleItem({ title: { ja: '<b>テスト</b>', 'zh-Hant': '<b>測試</b>', en: '<b>Test</b>' } })],
      roster: [],
      links: new Map(),
      now: new Date('2026-11-22T00:00:00Z'),
    });
    const tree = await EventsPage({ params: Promise.resolve({ locale: 'ja' }) });
    expect(reads.getNewsPageData).toHaveBeenCalledTimes(1);
    type Node = { type?: unknown; props?: Record<string, unknown> } | null;
    const shell = tree as { type: unknown; props: { children: Node[] } };
    // The shell stays the page's root element; the script is its last child,
    // right after the feed (other children may come and go above them).
    expect(shell.type).toBe('ConsolePageShell');
    const children = shell.props.children;
    expect(children.slice(-2).map((child) => child?.type)).toEqual(['FeedDesign', 'script']);
    const scriptEl = children.at(-1);
    expect(scriptEl?.props?.type).toBe('application/ld+json');
    const html = (scriptEl?.props?.dangerouslySetInnerHTML as { __html: string }).__html;
    expect(html).toContain('"ItemList"');
    expect(html).not.toContain('<');
    expect(html).toContain('\\u003cb>テスト\\u003c/b>');
    expect(() => JSON.parse(html)).not.toThrow();
  });
});
