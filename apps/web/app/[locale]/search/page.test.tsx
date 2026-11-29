import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('@/lib/search/queries', () => ({
  runSearch: reads.run,
  SEARCH_PAGE_SIZE: 24,
  isSearchTab: (v: unknown) => typeof v === 'string' && ['all', 'channels', 'streams', 'archive', 'songs', 'clips', 'clippers'].includes(v),
}));
vi.mock('@/lib/i18n-server', () => ({ getRequestLocale: async () => 'en', tFor: () => (key: string) => key }));
vi.mock('next/link', () => ({ default: 'a' }));
vi.mock('next/navigation', () => ({ redirect: (href: string) => { throw new Error(`redirect:${href}`); } }));
import SearchPage, { generateMetadata } from './page';
import { SearchBusyError } from '@/lib/search/budget-error';

type Element = ReactElement<Record<string, unknown>>;
function find(node: ReactNode, match: (element: Element) => boolean): Element | undefined {
  if (Array.isArray(node)) {
    for (const child of node) { const found = find(child, match); if (found) return found; }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (match(node)) return node;
  return find(node.props.children as ReactNode, match);
}
function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join(' ');
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!isValidElement<Record<string, unknown>>(node)) return '';
  return text(node.props.children as ReactNode);
}
const resultsOf = async (params: Record<string, string>) => {
  const tree = await SearchPage({ searchParams: Promise.resolve(params) });
  return find(tree, (e) => typeof e.type === 'function' && e.type.name === 'Results');
};
const render = async (params: Record<string, string>) => {
  const element = (await resultsOf(params))!;
  return (element.type as (props: unknown) => Promise<ReactNode>)(element.props);
};
const empty = (archiveTotal = 0) => ({
  channels: [], categories: [], live: [], upcoming: [], archive: { rows: [], total: archiveTotal },
  songs: { rows: [], total: 0 }, clips: { rows: [], hasNext: false, total: 0 }, clipChannels: [], aliasLabel: null,
});

beforeEach(() => { vi.clearAllMocks(); reads.run.mockResolvedValue(empty()); });

describe('search page under the D1 search budget', () => {
  it('renders the tabs and a busy notice when the budget refuses the search', async () => {
    reads.run.mockRejectedValue(new SearchBusyError(30));
    const tree = await render({ q: 'apex', tab: 'archive' });
    expect(find(tree, (e) => e.props.className === 'ts-search-tabs')).toBeDefined();
    expect(find(tree, (e) => e.props.className === 'ts-search-busy')).toBeDefined();
    expect(text(tree)).toContain('search.busyTitle');
    expect(text(tree)).toContain('search.busyHelp');
  });

  it('rethrows any other failure', async () => {
    reads.run.mockRejectedValue(new Error('database down'));
    await expect(render({ q: 'apex' })).rejects.toThrow('database down');
  });

  it('still redirects a page past the end (F13)', async () => {
    reads.run.mockResolvedValue(empty(30));
    await expect(render({ q: 'apex', tab: 'archive', page: '5' })).rejects.toThrow('redirect:/search?q=apex&tab=archive&page=2');
  });

  it('drops a surrogate pair split by the 100-unit slice instead of failing', async () => {
    const results = await resultsOf({ q: 'a'.repeat(99) + '😀' });
    expect(results?.props.q).toBe('a'.repeat(99));
    await (results!.type as (props: unknown) => Promise<ReactNode>)(results!.props);
    expect(reads.run).toHaveBeenCalledWith('a'.repeat(99), { tab: 'all', page: 1 });
  });

  it('keeps branch/game on tabs and the past-end redirect', async () => {
    const tree = await render({ q: 'apex', branch: 'jp', game: 'apex' });
    const tab = find(tree, (e) => e.props.className === 'ts-search-tab' && text(e.props.children as ReactNode) === 'search.tabClips');
    expect(tab?.props.href).toBe('/search?q=apex&tab=clips&branch=jp&game=apex');
    reads.run.mockResolvedValue(empty(30));
    await expect(render({ q: 'apex', tab: 'archive', page: '5', branch: 'en' })).rejects.toThrow(
      'redirect:/search?q=apex&tab=archive&page=2&branch=en',
    );
  });

  it('autofocuses the box only on the empty page, and a new query keeps the tab', async () => {
    const input = async (params: Record<string, string>) => {
      const tree = await SearchPage({ searchParams: Promise.resolve(params) });
      return find(tree, (e) => e.type === 'form')!;
    };
    const emptyForm = await input({});
    expect(find(emptyForm, (e) => e.props.name === 'q')?.props.autoFocus).toBe(true);
    const resultsForm = await input({ q: 'apex', tab: 'songs' });
    expect(find(resultsForm, (e) => e.props.name === 'q')?.props.autoFocus).toBe(false);
    expect(find(resultsForm, (e) => e.props.name === 'tab')?.props.value).toBe('songs');
  });

  it('counts clips by the whole match, not the rows on this page', async () => {
    reads.run.mockResolvedValue({
      ...empty(),
      clips: { rows: [{ id: 'c1' }], hasNext: true, total: 57 },
    });
    const tree = await render({ q: 'apex' });
    const section = find(tree, (e) => e.props.title === 'search.sectionClips');
    expect(section?.props.count).toBe(57);
  });

  it('is noindex only when there is a query', async () => {
    const metadata = (params: Record<string, string | string[]>) => generateMetadata({ searchParams: Promise.resolve(params) });
    expect((await metadata({ q: 'apex' })).robots).toEqual({ index: false, follow: false });
    expect((await metadata({ q: ['apex', ''] })).robots).toEqual({ index: false, follow: false });
    for (const params of [{}, { q: '' }, { q: '   ' }, { q: ['', 'apex'] }] as Record<string, string | string[]>[]) {
      const result = await metadata(params);
      expect(result.robots).toBeUndefined();
      expect(result.alternates).toBeDefined();
    }
  });
});
