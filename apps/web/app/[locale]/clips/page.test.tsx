import { isValidElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
const reads = vi.hoisted(() => ({ session: vi.fn(), feed: vi.fn(), favorites: vi.fn(), user: vi.fn(), talents: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: reads.session }));
vi.mock('@/lib/clips/queries', () => ({ listClips: reads.feed, listFavoriteClips: reads.favorites, getUserClipState: reads.user, listTalentsWithClips: reads.talents }));
vi.mock('@/lib/i18n-server', () => ({ getRequestLocale: async () => 'en', tFor: () => (key: string) => key }));
vi.mock('./_clips-client', () => ({ ClipsClient: 'clips-client' }));
vi.mock('next/link', () => ({ default: 'a' }));
vi.mock('next/navigation', () => ({ redirect: (href: string) => { throw new Error(href); } }));
import Page from './page';
import { CollectionPager } from '@/components/collection';
import { ConsolePageShell } from '@/components/console/page-shell';
beforeEach(() => {
  vi.clearAllMocks(); reads.session.mockResolvedValue({ profile: { id: 'owner' } });
  reads.feed.mockResolvedValue({ clips: [], hasNext: false, total: 0 }); reads.favorites.mockResolvedValue({ clips: [{ id: 'old-favorite' }], hasNext: true, total: 73 }); reads.talents.mockResolvedValue([]);
});
function client(node: ReactNode): Record<string, unknown> | undefined {
  if (Array.isArray(node)) { for (const child of node) { const found = client(child); if (found) return found; } }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  return node.type === 'clips-client' ? node.props : client(node.props.children as ReactNode);
}
it('uses the session owner for one favorite-page read and retains mode across filters', async () => {
  const tree = await Page({ searchParams: Promise.resolve({ favorites: '1', lang: 'en', shorts: 'no', talent: 'talent', page: '2' }) });
  expect(reads.favorites).toHaveBeenCalledOnce();
  expect(reads.favorites).toHaveBeenCalledWith('owner', { languages: ['en'], shorts: false, talentSlugs: ['talent'], range: '7d', year: null, from: null, to: null }, 2);
  expect(reads.feed).not.toHaveBeenCalled(); expect(reads.user).not.toHaveBeenCalled();
  const props = client(tree)!;
  expect(props.favoritesOnly).toBe(true);
  expect(props.userState).toEqual({ favoriteIds: ['old-favorite'], blockedClipIds: [], blockedChannelIds: [] });
  expect(props.archive).toMatchObject({ members: ['talent'], range: '7d', page: 2 });
});
it('does not auto-widen a private favorites request into a second query', async () => {
  reads.favorites.mockResolvedValue({ clips: [], hasNext: false, total: 0 });
  await Page({ searchParams: Promise.resolve({ favorites: '1' }) });
  expect(reads.favorites).toHaveBeenCalledOnce(); expect(reads.feed).not.toHaveBeenCalled();
});
it('requires login before private reads and preserves the relative return URL', async () => {
  reads.session.mockResolvedValue(null);
  await expect(Page({ searchParams: Promise.resolve({ favorites: '1', lang: 'ja' }) })).rejects.toThrow('/login?next=%2Fclips%3Flang%3Dja%26favorites%3D1');
  expect(reads.favorites).not.toHaveBeenCalled(); expect(reads.feed).not.toHaveBeenCalled();
});

it('indexes the whole clip catalogue on the first page', async () => {
  reads.feed.mockResolvedValue({ clips: [{ id: 'clip' }], hasNext: true, total: 12_289 });
  const tree = await Page({ searchParams: Promise.resolve({ lang: 'all', range: 'all' }) });
  const pager = tree.props.children.find((child: ReactNode) => isValidElement(child) && child.type === CollectionPager);
  expect(pager.props.lastPage).toBe(513);
  expect(pager.props.total).toBe(12_289);
  expect(pager.props.pageHref(513)).toBe('/clips?lang=all&range=all&page=513');
});

it('recovers an empty deep page without widening the selected language', async () => {
  reads.feed.mockResolvedValue({ clips: [], hasNext: false, total: 49 });
  await expect(Page({ searchParams: Promise.resolve({ page: '1000' }) })).rejects.toThrow('/clips?lang=en&range=7d&page=3');
  expect(reads.feed).toHaveBeenCalledOnce();
});

it('defaults to seven days and keeps that bound when language auto-widens', async () => {
  const tree = await Page({ searchParams: Promise.resolve({}) });
  expect(reads.feed).toHaveBeenCalledTimes(2);
  for (const [filters] of reads.feed.mock.calls) expect(filters.range).toBe('7d');
  const props = client(tree)!;
  expect(props.archive).toMatchObject({ range: '7d', year: null, from: null, to: null });
});

it('retains the chosen range across paging and other filters, resetting pages on a range change', async () => {
  reads.feed.mockResolvedValue({ clips: [{ id: 'recent' }], total: 80 });
  const tree = await Page({ searchParams: Promise.resolve({ lang: 'ja', range: '1m', shorts: 'only', talent: 'talent', page: '2' }) });
  expect(reads.feed).toHaveBeenCalledWith({ languages: ['ja'], range: '1m', shorts: true, talentSlugs: ['talent'], year: null, from: null, to: null }, { limit: 24, offset: 24 });
  const pager = tree.props.children.find((child: ReactNode) => isValidElement(child) && child.type === CollectionPager);
  expect(pager.props.pageHref(3)).toBe('/clips?lang=ja&shorts=only&range=1m&member=talent&page=3');
});

it('preserves the time range through favorite-mode login', async () => {
  reads.session.mockResolvedValue(null);
  await expect(Page({ searchParams: Promise.resolve({ favorites: '1', range: 'all' }) }))
    .rejects.toThrow('/login?next=%2Fclips%3Ffavorites%3D1%26range%3Dall');
  expect(reads.favorites).not.toHaveBeenCalled();
});

it('wraps /clips in ConsolePageShell with explore breadcrumb and title', async () => {
  reads.feed.mockResolvedValue({ clips: [{ id: 'clip' }], hasNext: false, total: 1 });
  const tree = await Page({ searchParams: Promise.resolve({ lang: 'all' }) });
  expect(tree.type).toBe(ConsolePageShell);
  expect(tree.props.title).toBe('clips.title');
  expect(tree.props.crumb).toEqual([{ label: 'nav.explore', href: '/' }, { label: 'clips.title' }]);
});
