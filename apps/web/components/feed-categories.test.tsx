// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from './i18n-provider';
import { FeedCategories, type FeedCategoryId } from './feed-categories';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ prefetch: vi.fn() }),
}));

const base: ComponentProps<typeof FeedCategories> = {
  counts: { live: 5, upcoming: 2, recent: 3 },
  atLimit: { live: false, upcoming: false, recent: false },
  initial: 'live',
  links: { live: '/streams/live', upcoming: '/streams/upcoming', recent: '/streams?range=3d' },
  panels: { live: <p>Live rows</p>, upcoming: <p>Tsuna scheduled</p>, recent: <p>Recent rows</p> },
  activeGame: null,
  clearHref: '/',
};

describe('FeedCategories refreshes', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  async function render(props: Partial<ComponentProps<typeof FeedCategories>> = {}) {
    await act(async () => {
      root.render(<I18nProvider locale="en"><FeedCategories {...base} {...props} /></I18nProvider>);
    });
  }

  function tab(id: FeedCategoryId) {
    return host.querySelector<HTMLButtonElement>(`button[aria-controls$="-panel-${id}"]`)!;
  }

  function expectActive(id: FeedCategoryId) {
    const selected = host.querySelectorAll('[role="tab"][aria-selected="true"]');
    expect(selected).toHaveLength(1);
    expect(selected[0]).toBe(tab(id));
    expect(tab(id).disabled).toBe(false);
    expect(tab(id).tabIndex).toBe(0);
    const visible = [...host.querySelectorAll<HTMLDivElement>('[role="tabpanel"]')].filter((panel) => !panel.hidden);
    expect(visible).toHaveLength(1);
    expect(visible[0]!.id).toBe(tab(id).getAttribute('aria-controls'));
    return visible[0]!;
  }

  it('keeps Upcoming visible when it merges into Live, and restores that choice when split', async () => {
    await render();
    await act(async () => tab('upcoming').click());
    expectActive('upcoming');

    await render({
      counts: { live: 4, upcoming: 2, recent: 3 },
      merged: true,
      panels: { ...base.panels, live: <p>Live rows and Tsuna scheduled</p> },
    });
    expectActive('live');
    expect(tab('upcoming')).toBeNull();
    expect(host.querySelector('.ts-catrail__link')?.getAttribute('href')).toBe('/streams/upcoming');

    await render();
    expect(expectActive('upcoming').textContent).toBe('Tsuna scheduled');
  });

  it('drops "See all live" when the Live tab already shows every live stream', async () => {
    await render();
    expectActive('live');
    expect(host.querySelector('.ts-catrail__link')).toBeNull();

    await render({ atLimit: { ...base.atLimit, live: true } });
    expect(host.querySelector('.ts-catrail__link')?.getAttribute('href')).toBe('/streams/live');

    await act(async () => tab('upcoming').click());
    expect(host.querySelector('.ts-catrail__link')?.getAttribute('href')).toBe('/streams/upcoming');
  });

  it('shows an active branch as a chip whose clear link turns a saved preference off explicitly', async () => {
    await render();
    expect(host.querySelector('[aria-label="Show all branches"]')).toBeNull();

    // The feed HTML is shared, so the saved preference is read in the browser.
    document.cookie = 'ts-branch=JP; path=/';
    try {
      await render({ activeBranch: 'JP', activeGame: 'apex' });
      const clear = host.querySelector<HTMLAnchorElement>('a[aria-label="Show all branches"]');
      expect(clear?.getAttribute('href')).toBe('/?branch=all&game=apex');
      expect(clear?.closest('.ts-catrail__game')?.textContent).toContain('JP');
    } finally {
      document.cookie = 'ts-branch=; path=/; max-age=0';
    }
  });

  it('clears a branch that came only from the URL onto the static home', async () => {
    await render({ activeBranch: 'EN' });
    expect(host.querySelector('a[aria-label="Show all branches"]')?.getAttribute('href')).toBe('/');
  });

  it('moves from an empty selected bucket to the new server-selected bucket', async () => {
    await render();
    expectActive('live');
    await render({ counts: { live: 0, upcoming: 0, recent: 3 }, initial: 'recent' });
    expectActive('recent');
    expect(tab('live').disabled).toBe(true);
    expect(tab('live').tabIndex).toBe(-1);
  });

  it('preserves a still-valid user choice when the server initial selection changes', async () => {
    await render();
    await act(async () => tab('recent').click());
    await render({ initial: 'upcoming' });
    expectActive('recent');
  });

  it('uses the first nonempty bucket when both preferred and initial buckets are empty', async () => {
    await render();
    await render({ counts: { live: 0, upcoming: 2, recent: 3 }, initial: 'live' });
    expectActive('upcoming');
    await act(async () => {
      tab('upcoming').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expectActive('recent');
    expect(document.activeElement).toBe(tab('recent'));
  });
});
