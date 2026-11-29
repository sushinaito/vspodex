import { isValidElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { channelMetaDescription } from '@/lib/seo-descriptions';

// Failure modes documented before implementation:
// 1. /channel/[slug] set openGraph without twitter, causing X/Twitter shares to
//    inherit the generic site card instead of the channel's banner/title/description.
// 2. /channel/[slug]/schedule.ics existed as a Route Handler with zero UI links.
// 3. (review of #1674) A square avatar sent as a `summary_large_image` card is
//    cropped to 2:1. The card follows the image's shape: `summary` for the
//    avatar, `summary_large_image` for a wide banner or the 1200×630 brand card.

const reads = vi.hoisted(() => ({
  getChannelBySlug: vi.fn(),
  listChannelStreams: vi.fn(),
  listChannelPlatformLinks: vi.fn(),
  getStreamCollaboratorBriefs: vi.fn(),
  listChannelPlaylists: vi.fn(),
}));

vi.mock('@/lib/streams/queries', () => ({
  getChannelBySlug: reads.getChannelBySlug,
  listChannelStreams: reads.listChannelStreams,
  listChannelPlatformLinks: reads.listChannelPlatformLinks,
}));
vi.mock('@/lib/collaborators/queries', () => ({ getStreamCollaboratorBriefs: reads.getStreamCollaboratorBriefs }));
vi.mock('@/lib/channel-playlists/queries', () => ({ listChannelPlaylists: reads.listChannelPlaylists }));
vi.mock('./_clips-section', () => ({ ChannelClipsSection: 'ChannelClipsSection' }));
vi.mock('./_live-hero', () => ({ LiveHero: 'LiveHero' }));
vi.mock('./_scroll-reset', () => ({ ChannelScrollReset: 'ChannelScrollReset' }));
vi.mock('@/components/favorite-button', () => ({ FavoriteButton: 'FavoriteButton' }));
vi.mock('@/components/member-badges', () => ({ MemberBadges: 'MemberBadges' }));
vi.mock('@/components/console/page-shell', () => ({ ConsolePageShell: 'ConsolePageShell' }));
vi.mock('@/components/console/grid', () => ({ ConsoleGrid: 'ConsoleGrid' }));
vi.mock('@/components/expandable-text', () => ({ ExpandableText: 'ExpandableText' }));
vi.mock('@/components/local-time', () => ({ LocalTime: 'LocalTime' }));
vi.mock('react-dom', () => ({ default: { preload: vi.fn() } }));

import ChannelPage, { generateMetadata } from './page';

function sampleChannel(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ch-1',
    slug: 'kaga-sumire',
    displayName: '花芽すみれ',
    bannerUrl: 'https://yt3.googleusercontent.com/banner-123',
    avatarUrl: 'https://yt3.googleusercontent.com/avatar-123',
    accentColor: '#b59ae8',
    country: 'JP',
    legacyTeam: null,
    debutDate: '2018-10-20',
    birthday: '04-02',
    fanmark: '👾',
    signatureGames: ['Apex Legends', 'VALORANT'],
    xHandle: 'sumire_kaga',
    subXHandle: null,
    description: 'ぶいすぽっ！所属の花芽すみれです',
    ...overrides,
  };
}

function findLinks(node: ReactNode, out: Array<{ type: unknown; props: Record<string, unknown> }> = []) {
  if (Array.isArray(node)) {
    for (const child of node) findLinks(child, out);
  } else if (isValidElement<Record<string, unknown>>(node)) {
    if (typeof node.props.href === 'string') {
      out.push({ type: node.type, props: node.props });
    }
    findLinks(node.props.children as ReactNode, out);
  }
  return out;
}

beforeEach(() => {
  vi.clearAllMocks();
  reads.getChannelBySlug.mockResolvedValue(sampleChannel());
  reads.listChannelStreams.mockResolvedValue([]);
  reads.listChannelPlatformLinks.mockResolvedValue([]);
  reads.getStreamCollaboratorBriefs.mockResolvedValue(new Map());
  reads.listChannelPlaylists.mockResolvedValue([]);
});

describe('/channel/[slug] Twitter card & .ics discovery link', () => {
  it('emits twitter card matching openGraph banner, title, and description', async () => {
    const ch = sampleChannel();
    const metadata = await generateMetadata({ params: Promise.resolve({ slug: 'kaga-sumire', locale: 'ja' }) });
    const description = channelMetaDescription('ja', ch);

    expect(metadata.openGraph).toMatchObject({
      title: ch.displayName,
      description,
      url: '/ja/channel/kaga-sumire',
      type: 'website',
      images: [expect.objectContaining({ url: ch.bannerUrl })],
    });
    expect(metadata.twitter).toEqual({
      card: 'summary_large_image',
      title: ch.displayName,
      description,
      images: [ch.bannerUrl],
    });
  });

  it.each([
    ['a Twitch placeholder banner', 'https://static-cdn.jtvnw.net/jtv_user_pictures/channel-offline-image-1920x1080.png'],
    ['no banner', null],
  ])('uses the square avatar with a summary card when the channel has %s', async (_label, bannerUrl) => {
    const ch = sampleChannel({ bannerUrl });
    reads.getChannelBySlug.mockResolvedValue(ch);
    const metadata = await generateMetadata({ params: Promise.resolve({ slug: 'kaga-sumire', locale: 'en' }) });
    expect(metadata.openGraph).toMatchObject({
      images: [expect.objectContaining({ url: ch.avatarUrl })],
    });
    expect(metadata.twitter).toMatchObject({
      card: 'summary',
      images: [ch.avatarUrl],
    });
  });

  it('falls back to static localized brand OG PNG when channel has neither banner nor avatar', async () => {
    reads.getChannelBySlug.mockResolvedValue(sampleChannel({ bannerUrl: null, avatarUrl: null }));
    const metadata = await generateMetadata({ params: Promise.resolve({ slug: 'kaga-sumire', locale: 'zh-Hant' }) });
    expect(metadata.openGraph).toMatchObject({
      images: [expect.objectContaining({ url: '/brand/og-zh-Hant.png' })],
    });
    expect(metadata.twitter).toMatchObject({
      card: 'summary_large_image',
      images: ['/brand/og-zh-Hant.png'],
    });
  });

  it('surfaces a subtle non-prefetching Calendar (.ics) link to /channel/<slug>/schedule.ics', async () => {
    const tree = await ChannelPage({ params: Promise.resolve({ slug: 'kaga-sumire', locale: 'en' }) });
    const links = findLinks(tree);
    const ics = links.find((l) => l.props.href === '/channel/kaga-sumire/schedule.ics');
    expect(ics).toBeDefined();
    // Plain <a> (not next/link) avoids prefetching and avoids an rsc:1 request to text/calendar.
    expect(ics?.type).toBe('a');
  });
});
