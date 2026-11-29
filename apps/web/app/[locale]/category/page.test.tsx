// The directory page under the D1 category budget (PR #1372 round 1).
// Failure mode: a store read refused after admission (the request's ceiling)
// throws SearchBusyError out of the page into Next's error handling, after
// the loading shell has gone out with a 200. Expected: the page renders the
// category busy notice inside its shell instead; any other failure still
// throws. Keeping that response out of the shared cache is the Worker's job
// (response-cache.mjs, native-backend.ts), not this page's status code.
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('@/lib/streams/category-directory', () => ({ listCategoryDirectory: reads.list }));
vi.mock('@/lib/i18n-route', () => ({ localeFromParams: async () => 'en' }));
vi.mock('@/lib/i18n-server', () => ({ tFor: () => (key: string) => key }));
vi.mock('next/link', () => ({ default: 'a' }));
import CategoryPage from './page';
import { CategoryWall } from './_wall';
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
const render = () => CategoryPage({ params: Promise.resolve({ locale: 'en' }) });

beforeEach(() => { vi.clearAllMocks(); reads.list.mockResolvedValue([]); });

describe('category directory page under the D1 category budget', () => {
  it('renders the busy notice in the page shell when a read is refused', async () => {
    reads.list.mockRejectedValue(new SearchBusyError(60));
    const tree = await render();
    expect(tree.props.title).toBe('categories.title');
    expect(find(tree, (e) => e.type === CategoryWall)).toBeUndefined();
    const notice = find(tree, (e) => e.props.role === 'status');
    expect(notice).toBeDefined();
    expect(text(notice)).toContain('categories.busyTitle');
    expect(text(notice)).toContain('categories.busyHelp');
    const links: string[] = [];
    find(notice, (e) => { if (typeof e.props.href === 'string') links.push(e.props.href); return false; });
    expect(links).toEqual(['/streams', '/channels']);
  });

  it('rethrows any other failure', async () => {
    reads.list.mockRejectedValue(new Error('database down'));
    await expect(render()).rejects.toThrow('database down');
  });

  it('renders the wall otherwise', async () => {
    const tree = await render();
    expect(find(tree, (e) => e.type === CategoryWall)?.props.rows).toEqual([]);
    expect(find(tree, (e) => e.props.role === 'status')).toBeUndefined();
  });
});
