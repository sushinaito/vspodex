import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { POSTS_PAGE_SIZE, PagedPosts } from './_paged-posts';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ prefetch: vi.fn() }),
}));

const rows = (n: number) => Array.from({ length: n }, (_, i) => <li key={i}>post {i + 1}</li>);

describe('PagedPosts', () => {
  it('renders one page of posts and a pager when there are more', () => {
    const html = renderToStaticMarkup(
      <I18nProvider locale="en">
        <PagedPosts label="Pagination">{rows(POSTS_PAGE_SIZE * 2 + 3)}</PagedPosts>
      </I18nProvider>,
    );
    expect(html.match(/<li>post/g)).toHaveLength(POSTS_PAGE_SIZE);
    expect(html).toContain(`post ${POSTS_PAGE_SIZE}<`);
    expect(html).not.toContain(`post ${POSTS_PAGE_SIZE + 1}<`);
    expect(html).toContain('aria-label="Pagination"');
  });

  it('shows no pager for a single page', () => {
    const html = renderToStaticMarkup(
      <I18nProvider locale="en">
        <PagedPosts label="Pagination">{rows(3)}</PagedPosts>
      </I18nProvider>,
    );
    expect(html.match(/<li>post/g)).toHaveLength(3);
    expect(html).not.toContain('aria-label="Pagination"');
  });
});
