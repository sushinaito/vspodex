// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { FullscreenButton } from './layout-controls';

it('keeps the exit control accurate when the toolbar remounts inside a fullscreen grid', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  container.className = 'ts-mv-surface';
  document.body.append(container);
  const root = createRoot(container);
  const descriptor = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
  const support = Object.getOwnPropertyDescriptor(document, 'fullscreenEnabled');
  Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true });
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: container });
  try {
    const render = async (count: number) => act(async () => root.render(
      <I18nProvider locale="en"><FullscreenButton key={count} target=".ts-mv-surface" wholeGrid /></I18nProvider>,
    ));
    await render(4);
    expect(container.querySelector('button')?.getAttribute('aria-pressed')).toBe('true');
    await render(3);
    expect(container.querySelector('button')?.textContent).toBe('Exit fullscreen');
    expect(container.querySelector('button')?.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    expect(container.querySelector('button')?.textContent).toBe('Fullscreen grid');
    expect(container.querySelector('button')?.getAttribute('aria-pressed')).toBe('false');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    if (descriptor) Object.defineProperty(document, 'fullscreenElement', descriptor);
    else Reflect.deleteProperty(document, 'fullscreenElement');
    if (support) Object.defineProperty(document, 'fullscreenEnabled', support);
    else Reflect.deleteProperty(document, 'fullscreenEnabled');
    vi.unstubAllGlobals();
  }
});
