// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { registerPlayerTimeGetter } from './_player-time';
import { ShareButton } from './_share-button';

let host: HTMLDivElement;
let root: Root;
let unregister: () => void;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  // The player reports 12:34 into the video.
  unregister = registerPlayerTimeGetter(() => 754);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  unregister();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openMenu(node: React.ReactNode) {
  await act(async () => root.render(<I18nProvider locale="en">{node}</I18nProvider>));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click());
  const menu = document.querySelector('.ts-share-menu')!;
  const xHref = menu.querySelector<HTMLAnchorElement>('a[role="menuitem"]')!.href;
  return { menu, sharedUrl: new URL(xHref).searchParams.get('url')! };
}

/**
 * Failure mode: clip, external-guest and live pages never read `?t=`, so a
 * timestamped share there opens at 0:00. The button must offer no timestamp,
 * and put none in the X link, unless the caller opts in for a page that seeks.
 */
it('offers no timestamp share unless the caller opts in', async () => {
  const { menu, sharedUrl } = await openMenu(<ShareButton title="Clip" />);
  expect(menu.textContent).not.toContain('Copy link at');
  expect(new URL(sharedUrl).searchParams.has('t')).toBe(false);
});

it('offers the timestamp share where the page honours ?t=', async () => {
  const { menu, sharedUrl } = await openMenu(<ShareButton title="Archive" allowTimestamp />);
  expect(menu.textContent).toContain('Copy link at');
  expect(new URL(sharedUrl).searchParams.get('t')).toBe('754');
});

/**
 * Failure modes from PR #1672 review round 1:
 * 1. The menu is portalled to the end of body. Opening it must move focus to
 *    its first item without scrolling, arrows and Home/End move between items,
 *    Escape closes and returns focus to Share, and Tab closes it from Share so
 *    focus continues beside the trigger rather than past the whole page.
 * 2. The menu closes on page scroll, but its own scrolling (a menu taller than
 *    the room it has) must not close it.
 * 3. Placement keeps the menu inside the viewport and off the player; when no
 *    side has room for all of it, it scrolls inside the largest safe area.
 * 4. The watch page caps `?t=` at 24 hours, so a later position is not offered.
 */
function menuItems() {
  return [...document.querySelectorAll<HTMLElement>('.ts-share-menu [role="menuitem"]')];
}
async function press(key: string) {
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}
function trigger() {
  return host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
}

it('moves keyboard focus into the menu and between its items', async () => {
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  await openMenu(<ShareButton title="Archive" allowTimestamp />);
  const items = menuItems();
  expect(items).toHaveLength(3);
  expect(document.activeElement).toBe(items[0]);
  expect(focus.mock.calls.some(([options]) => options?.preventScroll === true)).toBe(true);
  await press('ArrowDown');
  expect(document.activeElement).toBe(items[1]);
  await press('End');
  expect(document.activeElement).toBe(items[2]);
  await press('ArrowDown');
  expect(document.activeElement).toBe(items[0]);
  await press('ArrowUp');
  expect(document.activeElement).toBe(items[2]);
  await press('Home');
  expect(document.activeElement).toBe(items[0]);
  await press('Escape');
  expect(document.querySelector('.ts-share-menu')).toBeNull();
  expect(document.activeElement).toBe(trigger());
});

it('closes on Tab with focus back on Share, so Tab continues beside it', async () => {
  await openMenu(<ShareButton title="Clip" />);
  await press('Tab');
  expect(document.querySelector('.ts-share-menu')).toBeNull();
  expect(document.activeElement).toBe(trigger());
});

it('stays open while the menu scrolls itself and closes when the page scrolls', async () => {
  const { menu } = await openMenu(<ShareButton title="Clip" />);
  await act(async () => { menu.dispatchEvent(new Event('scroll')); });
  expect(document.querySelector('.ts-share-menu')).not.toBeNull();
  await act(async () => { document.dispatchEvent(new Event('scroll')); });
  expect(document.querySelector('.ts-share-menu')).toBeNull();
});

describe('placement near the bottom of the viewport', () => {
  let player: HTMLDivElement;
  let restoreScrollHeight: () => void;
  beforeEach(() => {
    vi.stubGlobal('innerHeight', 900);
    vi.stubGlobal('innerWidth', 1280);
    player = document.createElement('div');
    player.className = 'ts-watch-player';
    document.body.append(player);
    vi.spyOn(player, 'getBoundingClientRect').mockReturnValue(
      { top: 0, bottom: 810, left: 0, right: 1280, width: 1280, height: 810, x: 0, y: 0 } as DOMRect,
    );
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) { return this.classList.contains('ts-share-menu') ? 150 : 0; },
    });
    restoreScrollHeight = () => {
      if (original) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', original);
      else delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
    };
  });
  afterEach(() => {
    player.remove();
    restoreScrollHeight();
  });

  async function openAt(rect: { top: number; bottom: number; left: number; right: number }) {
    await act(async () => root.render(<I18nProvider locale="en"><ShareButton title="Archive" /></I18nProvider>));
    vi.spyOn(trigger(), 'getBoundingClientRect').mockReturnValue(
      { ...rect, width: rect.right - rect.left, height: rect.bottom - rect.top, x: rect.left, y: rect.top } as DOMRect,
    );
    await act(async () => trigger().click());
    const style = document.querySelector<HTMLElement>('.ts-share-menu')!.style;
    return { top: parseFloat(style.top), maxHeight: parseFloat(style.maxHeight) };
  }

  it('scrolls inside the visible area below the player when no side has room for all of it', async () => {
    // The reviewer's case: 900 px viewport, player bottom 810, Share at 830-862.
    const { top, maxHeight } = await openAt({ top: 830, bottom: 862, left: 1000, right: 1040 });
    expect(top).toBeGreaterThanOrEqual(814);
    expect(top + Math.min(150, maxHeight)).toBeLessThanOrEqual(892);
    expect(maxHeight).toBeLessThan(150);
  });

  it('opens below Share at full height when it fits', async () => {
    vi.spyOn(player, 'getBoundingClientRect').mockReturnValue(
      { top: 0, bottom: 590, left: 0, right: 1280, width: 1280, height: 590, x: 0, y: 0 } as DOMRect,
    );
    const { top, maxHeight } = await openAt({ top: 600, bottom: 632, left: 1000, right: 1040 });
    expect(top).toBe(638);
    expect(maxHeight).toBeGreaterThanOrEqual(150);
  });
});

it('offers no timestamp beyond the 24 hours the watch page honours', async () => {
  unregister();
  unregister = registerPlayerTimeGetter(() => 90_000);
  const { menu, sharedUrl } = await openMenu(<ShareButton title="Archive" allowTimestamp />);
  expect(menu.textContent).not.toContain('Copy link at');
  expect(new URL(sharedUrl).searchParams.has('t')).toBe(false);
});

/**
 * Review round 2 (P2-2): finishing a menu action removes the focused item, so
 * focus must return to Share instead of falling to the document body. This
 * holds for Copy, Copy at time, Share on X and native share.
 */
describe('focus after a menu action', () => {
  afterEach(() => {
    delete (navigator as { clipboard?: unknown }).clipboard;
    delete (navigator as { share?: unknown }).share;
  });

  it.each([
    ['Copy link', 0],
    ['Copy link at the current time', 1],
  ])('returns focus to Share once %s completes from the keyboard', async (_label, index) => {
    let finish!: () => void;
    const writeText = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await openMenu(<ShareButton title="Archive" allowTimestamp />);
    if (index > 0) await press('ArrowDown');
    expect(document.activeElement).toBe(menuItems()[index]);
    // Enter on a focused menu button activates it.
    await act(async () => (document.activeElement as HTMLElement).click());
    expect(writeText).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    expect(document.querySelector('.ts-share-menu')).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('leaves focus where the viewer went if they left the menu before Copy finished', async () => {
    let finish!: () => void;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })) },
    });
    const elsewhere = document.createElement('button');
    document.body.append(elsewhere);
    try {
      await openMenu(<ShareButton title="Archive" />);
      await act(async () => (document.activeElement as HTMLElement).click());
      // Focus moving outside dismisses the menu, as before.
      await act(async () => elsewhere.focus());
      expect(document.querySelector('.ts-share-menu')).toBeNull();
      await act(async () => { finish(); });
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });

  it('returns focus to Share after Share on X', async () => {
    await openMenu(<ShareButton title="Archive" />);
    const x = document.querySelector<HTMLAnchorElement>('.ts-share-menu a[role="menuitem"]')!;
    // jsdom cannot open the new tab; the component's handler still runs.
    x.addEventListener('click', (event) => event.preventDefault());
    x.focus();
    await act(async () => x.click());
    expect(document.querySelector('.ts-share-menu')).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('returns focus to Share after native share', async () => {
    const share = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    await openMenu(<ShareButton title="Archive" />);
    const items = menuItems();
    const native = items[items.length - 1]!;
    expect(native.textContent).toContain('Share');
    native.focus();
    await act(async () => native.click());
    expect(share).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.ts-share-menu')).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });
});
