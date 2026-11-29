import { isValidElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
const reads = vi.hoisted(() => ({ archive: vi.fn() }));
vi.mock('@/lib/subtitles/catalog', () => ({
  getSubtitleArchive: reads.archive, SUBTITLE_PAGE_SIZE: 24,
  getSubtitleFacets: async () => ({ total: 73 }),
  getSubtitleStats: async () => ({ hours: 10, members: 2, recent: 1, chat: 73, other: 0 }),
}));
vi.mock('@/lib/i18n-route', () => ({ localeFromParams: async () => 'en' }));
vi.mock('@/lib/i18n-server', () => ({ tFor: () => (key: string) => key }));
vi.mock('@/components/console/types', () => ({ serializeStream: (row: unknown) => row }));
vi.mock('@/components/console/sidebar-feedback', () => ({ SidebarFeedback: 'feedback' }));
vi.mock('next/navigation', () => ({ redirect: (href: string) => { throw new Error(href); } }));
import Page from './page';
import { CollectionPager } from '@/components/collection';

function pager(node: ReactNode): Record<string, unknown> | undefined {
  if (Array.isArray(node)) { for (const child of node) { const found = pager(child); if (found) return found; } }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  return node.type === CollectionPager ? node.props : pager(node.props.children as ReactNode);
}
beforeEach(() => { vi.clearAllMocks(); reads.archive.mockResolvedValue({ rows: [{ id: 'translated', publishedAt: new Date().toISOString() }], total: 73, page: 2 }); });
it('provides the full translation index and preserves time, member, sort and type in page jumps', async () => {
  const tree = await Page({ params: Promise.resolve({ locale: 'en' }), searchParams: Promise.resolve({ page: '2', range: '7d', member: 'talent', type: 'chat', sort: 'old' }) });
  const props = pager(tree)!;
  expect(props).toMatchObject({ page: 2, lastPage: 4, total: 73, pageSize: 24 });
  const url = new URL((props.pageHref as (n: number) => string)(4), 'https://example.test');
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ page: '4', range: '7d', member: 'talent', type: 'chat', sort: 'old' });
});
it('canonicalizes stale translation pages to the reader clamp without losing filters', async () => {
  reads.archive.mockResolvedValue({ rows: [], total: 25, page: 2 });
  const result = await Page({ params: Promise.resolve({ locale: 'en' }), searchParams: Promise.resolve({ page: '9999', type: 'chat', range: '1m' }) }).catch((error) => error as Error);
  expect(result).toBeInstanceOf(Error);
  const url = new URL((result as Error).message, 'https://example.test');
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ page: '2', type: 'chat', range: '1m' });
});

function findDetails(node: ReactNode): Record<string, unknown> | undefined {
  if (Array.isArray(node)) { for (const child of node) { const found = findDetails(child); if (found) return found; } }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  return node.type === 'details' ? node.props : findDetails(node.props.children as ReactNode);
}

it('collapses the beta disclaimer inside a closed <details> so subtitled videos sit above the fold', async () => {
  const tree = await Page({ params: Promise.resolve({ locale: 'en' }), searchParams: Promise.resolve({ page: '2' }) });
  const details = findDetails(tree);
  expect(details).toBeDefined();
  expect(details?.open).toBeFalsy();
});
