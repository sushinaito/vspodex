import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// `<PagerJump>` is a client component that reads the app router; outside Next
// there is none, so hand it an inert one. Only the markup is under test here.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => undefined }),
}));

import { CollectionPager } from './collection';

const labels = {
  prevLabel: 'Previous',
  nextLabel: 'Next',
  jumpLabel: 'Go to',
  jumpAria: 'Jump to page',
  jumpGo: 'Go',
  gapLabel: 'Skipped pages',
  pageAria: (n: number) => `Page ${n}`,
  rangeLabel: (from: string, to: string, total: string) => `Showing ${from}–${to} of ${total}`,
};

function render(page: number, lastPage: number, extra: Record<string, unknown> = {}) {
  return renderToStaticMarkup(
    <CollectionPager
      mode="pages"
      ariaLabel="Results"
      page={page}
      lastPage={lastPage}
      pageHref={(n) => (n > 1 ? `/streams?game=apex&page=${n}` : '/streams?game=apex')}
      locale="en"
      {...labels}
      {...extra}
    />,
  );
}


describe('CollectionPager (pages)', () => {

  it('prev/next carry rel and collapse to a disabled span at the ends', () => {
    const first = render(1, 10);
    expect(first).toContain('is-prev is-disabled');
    expect(first).toContain('rel="next"');
    expect(first).toContain('href="/streams?game=apex&amp;page=2"');

    const last = render(10, 10);
    expect(last).toContain('is-next is-disabled');
    expect(last).toContain('rel="prev"');
    expect(last).toContain('href="/streams?game=apex&amp;page=9"');

    const mid = render(5, 10);
    expect(mid).toContain('rel="prev"');
    expect(mid).toContain('rel="next"');
  });

  it('clamps the range line to the total on the last page', () => {
    const html = render(103, 103, { total: 3690, pageSize: 36 });
    expect(html).toContain('Showing 3,673–3,690 of 3,690');
  });

  it('a single page renders only the range line, or nothing', () => {
    expect(render(1, 1)).toBe('');
    const html = render(1, 1, { total: 12, pageSize: 36 });
    expect(html).toContain('Showing 1–12 of 12');
    expect(html).not.toContain('ts-coll-pager__pages');
    expect(html).not.toContain('type="number"');
  });

  it('does not claim a range of results for an unloaded out-of-range page', () => {
    expect(render(10, 3, { total: 72, pageSize: 24 })).not.toContain('Showing');
  });
});
