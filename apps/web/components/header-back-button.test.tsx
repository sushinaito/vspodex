// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';

const nav = {
  pathname: '/watch/youtube/abc',
  back: vi.fn(),
  replace: vi.fn(),
};

vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ back: nav.back, replace: nav.replace }),
}));

import { trackHeaderHistory } from '@/lib/header-back';
import { HeaderBackButton } from './header-back-button';

describe('HeaderBackButton', () => {
  let host: HTMLDivElement;
  let root: Root;
  let stop: () => void;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    nav.pathname = '/watch/youtube/abc';
    nav.back.mockReset();
    nav.replace.mockReset();
    history.replaceState({}, '', '/watch/youtube/abc');
    stop = trackHeaderHistory();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    stop();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it('returns to the previous in-tab page from a clip watch', async () => {
    history.replaceState({}, '', '/clips?channel=abc');
    history.pushState({}, '', '/watch/youtube/abc');
    await act(async () => {
      root.render(
        <I18nProvider locale="zh-Hant">
          <HeaderBackButton />
        </I18nProvider>,
      );
    });
    const button = host.querySelector<HTMLButtonElement>('.ts-header-back');
    expect(button).not.toBeNull();
    expect(button?.getAttribute('aria-label')).toBe('返回上一頁');
    await act(async () => {
      button?.click();
    });
    expect(nav.back).toHaveBeenCalledTimes(1);
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it('falls back to live home on a cold watch open', async () => {
    await act(async () => {
      root.render(
        <I18nProvider locale="zh-Hant">
          <HeaderBackButton />
        </I18nProvider>,
      );
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.ts-header-back')?.click();
    });
    expect(nav.back).not.toHaveBeenCalled();
    expect(nav.replace).toHaveBeenCalledWith('/');
  });
});
