import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/lib/i18n';
import { EMPTY_FACET_COUNTS } from '@/lib/streams/archive-filters';
import { I18nProvider } from '@/components/i18n-provider';
import { pathToActive } from '@/components/console/routes';

const io = vi.hoisted(() => ({
  list: vi.fn(async (): Promise<unknown[]> => []), total: vi.fn(async () => 72),
  feedCount: vi.fn(async () => 120), drops: vi.fn(async (_states: unknown[]) => [2]),
  facets: vi.fn(), games: vi.fn(async () => []), briefs: vi.fn(async () => new Map()),
  pathname: '/streams',
}));
vi.mock('@/lib/streams/queries', () => ({
  listArchiveStreams: io.list, listUpcomingStreams: io.list, listLiveStreams: io.list,
  getArchiveTotal: io.total, countFeedStreams: io.feedCount,
  getArchiveDropCounts: io.drops, getArchiveFacetCounts: io.facets, listArchiveGameOptions: io.games,
}));
vi.mock('@/lib/collaborators/queries', () => ({ getStreamCollaboratorBriefs: io.briefs }));
vi.mock('@/components/console/grid', () => ({ ConsoleGrid: () => <div>Fixture cards</div> }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => io.pathname,
  redirect: (href: string) => { throw new Error(`redirect:${href}`); },
  notFound: () => { throw new Error('notFound'); },
}));
vi.mock('@/components/auto-refresh', () => ({
  AutoRefresh: ({ intervalMs }: { intervalMs: number }) => <span>refresh:{intervalMs}</span>,
}));
import StreamsPage, { generateMetadata } from './page';
import { StreamStatusRefresh } from '@/components/stream-status-refresh';
import robots from '@/app/robots';

const props = (locale: Locale, status?: string[], query: Record<string, string> = {}) => ({
  params: Promise.resolve({ locale, status }), searchParams: Promise.resolve(query),
});
async function render(locale: Locale, status?: string[], query: Record<string, string> = {}) {
  return renderToStaticMarkup(<I18nProvider locale={locale}>{await StreamsPage(props(locale, status, query))}</I18nProvider>)
    .replaceAll('&amp;', '&');
}
beforeEach(() => {
  vi.clearAllMocks();
  io.total.mockResolvedValue(72);
  io.feedCount.mockResolvedValue(120);
  io.facets.mockResolvedValue({ ...EMPTY_FACET_COUNTS, total: 72 });
});

describe('unified streams route contract', () => {
  it.each(['en', 'ja', 'zh-Hant', 'zh-Hans'] as const)('retains %s for tabs, filters, recovery links and numbered pages', async (locale) => {
    const html = await render(locale, undefined, { game: 'apex', range: '3d', page: '2' });
    expect(html).toContain(`href="/${locale}/streams/live?game=apex"`);
    expect(html).toContain(`href="/${locale}/streams/upcoming?game=apex"`);
    expect(html).toContain(`href="/${locale}/streams?range=3d&game=apex"`);
    expect(html).toContain(`href="/${locale}/streams?range=3d"`); // Removing game resets pagination.
    expect(html).toContain(`href="/${locale}/streams"`); // Clear all keeps the language.
    expect(html).not.toContain('href="/streams');
    expect(io.list).toHaveBeenCalledWith(expect.objectContaining({ limit: 36, offset: 36 }));
    expect(io.total).toHaveBeenCalledWith(expect.objectContaining({ page: 1, sort: 'new' }));
    expect(io.drops).not.toHaveBeenCalled();
    expect(pathToActive(`/${locale}/streams`)).toBe('streams');
  });

  it('bounds empty-result rescue and never counts candidates retaining the clip marker', async () => {
    io.total.mockResolvedValue(0);
    await render('ja', undefined, { game: 'apex', flag: 'clip', member: Array.from({ length: 40 }, (_, i) => `channel-${i}`).join(',') });
    expect(io.drops).toHaveBeenCalledTimes(1);
    const candidates = io.drops.mock.calls[0]![0] as unknown as { flags: string[] }[];
    expect(candidates.length).toBeLessThanOrEqual(8);
    expect(candidates.every(candidate => !candidate.flags.includes('clip'))).toBe(true);
  });

  it('uses 60-row upcoming pages and redirects stale cursors/out-of-range pages within the locale', async () => {
    await render('ja', ['upcoming'], { page: '2', game: 'apex' });
    expect(io.list).toHaveBeenCalledWith(expect.objectContaining({ limit: 60, offset: 60, gameFilter: 'apex' }));
    await expect(StreamsPage(props('ja', ['upcoming'], { cursor: 'old', game: 'apex' })))
      .rejects.toThrow('redirect:/ja/streams/upcoming?game=apex');
    await expect(StreamsPage(props('ja', undefined, { page: '99999', game: 'apex' })))
      .rejects.toThrow('redirect:/ja/streams?game=apex&page=2');
    expect(io.list).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 359964 }));
  });

  it.each(['en', 'ja', 'zh-Hant', 'zh-Hans'] as const)('keeps the final upcoming row reachable in %s', async (locale) => {
    io.feedCount.mockResolvedValue(61);
    const html = await render(locale, ['upcoming'], { page: '2' });
    expect(io.list).toHaveBeenCalledWith(expect.objectContaining({ limit: 60, offset: 60 }));
    expect(html).toContain(`href="/${locale}/streams/upcoming"`);
    await expect(StreamsPage(props(locale, ['upcoming'], { page: '3' })))
      .rejects.toThrow(`redirect:/${locale}/streams/upcoming?page=2`);
  });

  it('rejects unknown statuses before any query', async () => {
    await expect(StreamsPage(props('en', ['live', 'extra']))).rejects.toThrow('notFound');
    expect(io.list).not.toHaveBeenCalled();
    expect(io.facets).not.toHaveBeenCalled();
  });

  it('uses localized canonical metadata only for bare entry URLs and blocks every facet family', async () => {
    expect(await generateMetadata(props('ja'))).toMatchObject({ alternates: { canonical: '/ja/streams' } });
    expect(await generateMetadata(props('ja', ['upcoming'], { page: '2' }))).toMatchObject({ robots: { index: false, follow: false } });
    const disallow = robots().rules;
    expect(disallow).toEqual(expect.arrayContaining([expect.objectContaining({ userAgent: '*', disallow: expect.arrayContaining([
      '/zh-Hans/streams?', '/ja/streams/live?', '/en/streams/upcoming?',
    ]) })]));
  });

  it.each(['', '/en', '/ja', '/zh-Hant', '/zh-Hans'])('never refreshes %s Past, but keeps moving tabs at 60 seconds', (prefix) => {
    for (const tab of ['', '/past', '/live', '/upcoming']) {
      io.pathname = `${prefix}/streams${tab}`;
      const html = renderToStaticMarkup(<StreamStatusRefresh />);
      expect(html).toBe(tab === '/live' || tab === '/upcoming' ? '<span>refresh:60000</span>' : '');
    }
  });

  it('clamps page-1 header/tab/pager count display to rows.length when rows.length < pageSize', async () => {
    io.list.mockResolvedValueOnce(
      Array.from({ length: 4 }, (_, i) => ({
        id: `s-${i}`,
        platform: 'youtube',
        platformVideoId: `vid-${i}`,
        title: `Upcoming ${i}`,
        status: 'scheduled',
        thumbnailUrl: null,
        scheduledStartAt: new Date('2026-11-23T12:00:00Z'),
        actualStartAt: null,
        actualEndAt: null,
        concurrentViewers: null,
        game: null,
        channel: { id: 'c1', slug: 'c1', displayName: 'Ch 1', avatarUrl: null, country: 'JP', accentColor: null },
      })),
    );
    // Separate count cache still reports 5 while page-1 fetched 4 (< 60).
    io.feedCount.mockResolvedValue(5);
    const html = await render('en', ['upcoming']);
    expect(html).toContain('Showing 1–4 of 4');
    expect(html).not.toContain('Showing 1–5 of 5');
  });
});
