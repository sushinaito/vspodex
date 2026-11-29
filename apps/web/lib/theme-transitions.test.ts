import { describe, expect, it, vi } from 'vitest';
import {
  THEME_TRANSITION_OVERRIDE,
  suppressThemeTransitions,
} from './theme-transitions';

describe('suppressThemeTransitions', () => {
  it('injects a transition:none stylesheet, flushes, then removes it on the next frame', () => {
    const style = {
      append: vi.fn(),
      remove: vi.fn(),
      setAttribute: vi.fn(),
    };
    const rafCbs: FrameRequestCallback[] = [];
    const doc = {
      createElement: vi.fn(() => style),
      createTextNode: vi.fn((text: string) => text),
      head: { append: vi.fn() },
      body: { offsetHeight: 42 },
      documentElement: { offsetHeight: 1 },
      defaultView: {
        requestAnimationFrame: (cb: FrameRequestCallback) => {
          rafCbs.push(cb);
          return rafCbs.length;
        },
      },
    } as unknown as Document;

    suppressThemeTransitions(doc);

    expect(doc.createElement).toHaveBeenCalledWith('style');
    expect(style.setAttribute).toHaveBeenCalledWith('data-ts-theme-swap', '');
    expect(style.append).toHaveBeenCalledWith(THEME_TRANSITION_OVERRIDE);
    expect(doc.head.append).toHaveBeenCalledWith(style);
    expect(style.remove).not.toHaveBeenCalled();
    expect(rafCbs).toHaveLength(1);

    rafCbs[0]?.(0);
    expect(style.remove).not.toHaveBeenCalled();
    expect(rafCbs).toHaveLength(2);

    rafCbs[1]?.(0);
    expect(style.remove).toHaveBeenCalledTimes(1);
  });

  it('drops the override immediately when requestAnimationFrame is missing', () => {
    const style = {
      append: vi.fn(),
      remove: vi.fn(),
      setAttribute: vi.fn(),
    };
    const doc = {
      createElement: vi.fn(() => style),
      createTextNode: vi.fn((text: string) => text),
      head: { append: vi.fn() },
      body: null,
      documentElement: { offsetHeight: 1 },
      defaultView: null,
    } as unknown as Document;

    suppressThemeTransitions(doc);
    expect(style.remove).toHaveBeenCalledTimes(1);
  });
});
