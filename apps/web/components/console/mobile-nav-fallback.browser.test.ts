import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The closed menu sheet is a full-viewport fixed box on every Console route.
 * Reduced transparency and engines without backdrop-filter used to paint an
 * opaque background on that box, blanking the page before the menu was opened.
 * This drives the real stylesheet in Chromium: closed, open, and open → close,
 * at phone and desktop widths, plus a rapid open → close → open under reduced
 * motion.
 *
 * CI runs this file on a 2-core runner, beside the other web fork and the
 * worker suite, so frames can arrive hundreds of milliseconds apart. Waits are
 * therefore tied to the sheet's own transitions finishing, never to fixed
 * sleeps or a fixed number of frames. The interruption test holds each real
 * CSS transition at an interior time while it paints before reversing it.
 * Reproduce that starvation locally with MENU_TEST_FRAME_JANK_MS=200, which
 * blocks the page's main thread for that long on every frame.
 *
 * A navigation is waited for by its own load event (matched by loader id),
 * never by a sleep: on 2026-11-10 a CI run read `document.documentElement`
 * 150 ms after `Page.navigate` and found it null. MENU_TEST_CPU_THROTTLE=60
 * slows the renderer that much locally.
 */

const chromeBin = findChrome();
const sentinel = [255, 0, 170] as const;
const contentMarker = [0, 229, 255] as const;
const frameJankMs = Number(process.env.MENU_TEST_FRAME_JANK_MS ?? 0);
const cpuThrottle = Number(process.env.MENU_TEST_CPU_THROTTLE ?? 0);

describe.skipIf(!chromeBin)('mobile menu sheet fallback paint', () => {
  const fixtures = writeFixtures();
  let chrome: Chrome | null = null;

  // A cold Chrome on a busy runner can take longer than any single test's
  // budget to open its debugging port; start it once, outside the tests.
  beforeAll(async () => {
    chrome = await Chrome.launch(chromeBin!);
  }, 90_000);

  afterAll(async () => {
    await chrome?.close();
    rmSync(fixtures.dir, { recursive: true, force: true });
  });

  it('leaves the page visible while the menu is closed', async () => {
    const page = await chrome!.page();

    const cases: Case[] = [
      { name: 'reduced transparency, dark, phone', href: fixtures.authored, width: 390, height: 844, theme: 'dark', transparency: 'reduce' },
      { name: 'reduced transparency, dark, desktop', href: fixtures.authored, width: 1280, height: 844, theme: 'dark', transparency: 'reduce' },
      { name: 'reduced transparency, light, phone', href: fixtures.authored, width: 390, height: 844, theme: 'light', transparency: 'reduce' },
      { name: 'reduced transparency, light, desktop', href: fixtures.authored, width: 1280, height: 844, theme: 'light', transparency: 'reduce' },
      { name: 'no backdrop-filter, dark, phone', href: fixtures.forcedFallback, width: 390, height: 844, theme: 'dark', transparency: 'no-preference' },
      { name: 'no backdrop-filter, dark, desktop', href: fixtures.forcedFallback, width: 1280, height: 844, theme: 'dark', transparency: 'no-preference' },
      { name: 'no backdrop-filter, light, phone', href: fixtures.forcedFallback, width: 390, height: 844, theme: 'light', transparency: 'no-preference' },
      { name: 'no backdrop-filter, light, desktop', href: fixtures.forcedFallback, width: 1280, height: 844, theme: 'light', transparency: 'no-preference' },
    ];

    for (const item of cases) {
      await show(page, item);
      expect(await sheetPaint(page), `${item.name} initial`).toMatchObject({ transparent: true });
      expect(await pageColor(page), `${item.name} initial page`).toBe('visible');

      await page.eval(`document.getElementById('ts-mobile-menu-sheet').classList.add('is-open')`);
      await settle(page);
      expect(await sheetPaint(page), `${item.name} open`).toMatchObject({ transparent: true });
      expect(await pageColor(page), `${item.name} open frost`).toBe('covered');
      await expectMenuContent(page, `${item.name} open content`);

      await page.eval(`document.getElementById('ts-mobile-menu-sheet').classList.remove('is-open')`);
      await settle(page);
      expect(await sheetPaint(page), `${item.name} after close`).toMatchObject({ transparent: true });
      expect(await pageColor(page), `${item.name} after close`).toBe('visible');
    }
  }, 120_000);

  it('keeps menu content painted after interrupting open and close transitions', async () => {
    const page = await chrome!.page();
    // Motion follows the OS setting only (the in-app override is retired), so
    // interruptible transitions exist only without reduced motion.
    const cases: (Case & { closingFrameStallMs?: number })[] = (['dark', 'light'] as const).flatMap((theme) => [390, 1280].map((width) => ({
      name: `full OS motion, ${theme}, ${width}px`,
      href: fixtures.authored, width, height: 844, theme,
      transparency: 'no-preference' as const, motion: 'no-preference' as const,
    })));
    cases.push({ name: 'full OS motion, dark, phone with a starved closing frame',
      href: fixtures.authored, width: 390, height: 844, theme: 'dark',
      transparency: 'no-preference', motion: 'no-preference', closingFrameStallMs: 4200 });
    for (const item of cases) {
      await show(page, item);
      const interrupted = await interruptTransitions(page, 'clip-path', item.closingFrameStallMs);
      expect(interrupted.opening, `${item.name} opening advanced`).toBeGreaterThan(0);
      expect(interrupted.opening, `${item.name} opening unfinished`).toBeLessThan(1);
      expect(interrupted.closing, `${item.name} closing advanced`).toBeGreaterThan(0);
      expect(interrupted.closing, `${item.name} closing unfinished`).toBeLessThan(1);
      expect(interrupted.events.filter((event) => event === 'transitioncancel').length, item.name).toBe(2);
      expect(interrupted.events.filter((event) => event === 'transitionrun').length, item.name).toBe(3);
      await settle(page);
      await expectMenuContent(page, `${item.name} settled open content`);
      expect(await sheetPaint(page), `${item.name} settled open wrapper`).toMatchObject({ transparent: true });
      expect(await pageColor(page), `${item.name} settled open`).toBe('covered');
      if (item.closingFrameStallMs && process.env.MENU_TEST_SCREENSHOT_PATH) {
        await page.screenshot(process.env.MENU_TEST_SCREENSHOT_PATH);
      }

      await page.eval(`document.getElementById('ts-mobile-menu-sheet').classList.remove('is-open')`);
      await settle(page);
      expect(await sheetPaint(page), `${item.name} settled closed`).toMatchObject({ transparent: true });
      expect(await pageColor(page), `${item.name} settled closed`).toBe('visible');
    }
  }, 60_000);

  it('keeps content painted after frame-separated toggles with default reduced motion', async () => {
    const page = await chrome!.page();
    for (const theme of ['dark', 'light'] as const) {
      for (const width of [390, 1280]) {
        const item: Case = { name: `default reduced motion, ${theme}, ${width}px`, href: fixtures.authored,
          width, height: 844, theme, transparency: 'reduce', motion: 'reduce' };
        await show(page, item);
        // The full stylesheet intentionally reduces transitions to 0.01ms.
        // Those cannot span frames; test distinct painted states instead of
        // inventing a longer transition that this user preference does not get.
        // Even a 0.01ms opacity transition stays pending until the compositor
        // starts it, so read each state once its transitions have finished.
        const states = await page.eval<{ open: boolean; opacity: number }[]>(`(async () => {
          const sheet = document.getElementById('ts-mobile-menu-sheet');
          const panel = document.querySelector('.ts-mobile-menu-sheet__panel');
          const settle = ${settleSource};
          const states = [];
          for (const open of [true, false, true]) {
            sheet.classList.toggle('is-open', open);
            await settle();
            states.push({ open, opacity: Number(getComputedStyle(panel).opacity) });
          }
          return states;
        })()`);
        expect(states, item.name).toEqual([{ open: true, opacity: 1 }, { open: false, opacity: 0 }, { open: true, opacity: 1 }]);
        await expectMenuContent(page, `${item.name} reopened content`);
      }
    }
  }, 45_000);

  it('rejects an open frost layer with invisible menu content', async () => {
    const page = await chrome!.page();
    for (const theme of ['dark', 'light'] as const) {
      await show(page, { name: `hidden-content control, ${theme}`, href: fixtures.authored,
        width: 390, height: 844, theme, transparency: 'reduce', motion: 'reduce' });
      await page.eval(`document.getElementById('ts-mobile-menu-sheet').classList.add('is-open')`);
      await settle(page);
      await expectMenuContent(page, `${theme} visible control`);
      await page.eval(`document.querySelector('.ts-mobile-menu-sheet__panel').style.visibility = 'hidden'`);
      try {
        // The old assertions all pass for this deliberately broken state.
        expect(await panelOpacity(page)).toBe(1);
        expect(await sheetPaint(page)).toMatchObject({ transparent: true });
        expect(await pageColor(page)).toBe('covered');
        // The same content assertion used above must reject that false green.
        await expect(expectMenuContent(page, `${theme} hidden control`)).rejects.toThrow();
      } finally {
        await page.eval(`document.querySelector('.ts-mobile-menu-sheet__panel').style.removeProperty('visibility')`);
      }
      await expectMenuContent(page, `${theme} restored control`);
    }
  }, 45_000);
});

// The harness's own navigation wait, on a transport this suite controls: what
// "Chrome" answers and when is decided here, and the deadline runs on a fake
// clock. No assertion depends on how fast a browser or the runner is, and no
// Chrome is needed. Failure modes (reviews of #1621): a load event from another
// navigation ends the wait before this document exists; a navigation Chrome
// refuses or cannot start is reported as loaded; a failed or timed-out
// navigation leaves a listener, a request or a timer behind; a command sent
// after the socket closed waits forever.
describe('CdpPage.navigate on a controlled transport', () => {
  const url = 'file:///fixture.html';
  const load = (frameId: string, loaderId: string) =>
    ({ method: 'Page.lifecycleEvent', params: { name: 'load', frameId, loaderId } });
  const idle = { listeners: 0, requests: 0 };

  function open() {
    const socket = new FakeSocket();
    return { socket, page: CdpPage.over(socket) };
  }

  /** Where a promise stands once every reaction that can run has run. Microtasks only: no timer, no I/O. */
  async function stateOf(promise: Promise<unknown>): Promise<'pending' | 'resolved' | 'rejected'> {
    let state: 'pending' | 'resolved' | 'rejected' = 'pending';
    promise.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    return state;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves at the load of its own navigation, not at any other load', async () => {
    const { socket, page } = open();
    const going = page.navigate(url);
    expect(socket.sent).toEqual([{ id: 1, method: 'Page.navigate', params: { url } }]);

    socket.receive(load('frame', 'old-loader')); // an earlier navigation, before the answer
    socket.receive({ id: 1, result: { frameId: 'frame', loaderId: 'new-loader' } });
    socket.receive(load('frame', 'old-loader')); // and after it
    socket.receive({ method: 'Page.loadEventFired', params: { timestamp: 1 } });
    socket.receive({ method: 'Page.lifecycleEvent', params: { name: 'DOMContentLoaded', frameId: 'frame', loaderId: 'new-loader' } });
    socket.receive(load('other-frame', 'new-loader'));
    expect(await stateOf(going)).toBe('pending');
    expect(page.waiting()).toEqual({ listeners: 1, requests: 0 });

    socket.receive(load('frame', 'new-loader'));
    expect(await stateOf(going)).toBe('resolved');
    expect(page.waiting()).toEqual(idle);
  });

  it('counts a load that arrives before the command is answered', async () => {
    const { socket, page } = open();
    const going = page.navigate(url);
    socket.receive(load('frame', 'new-loader'));
    expect(await stateOf(going)).toBe('pending');
    socket.receive({ id: 1, result: { frameId: 'frame', loaderId: 'new-loader' } });
    expect(await stateOf(going)).toBe('resolved');
    expect(page.waiting()).toEqual(idle);
  });

  it('fails when Chrome rejects the command, reports a load error, or starts no new document', async () => {
    const { socket, page } = open();

    const rejected = page.navigate('not a url');
    socket.receive({ id: 1, error: { message: 'Cannot navigate to invalid URL' } });
    await expect(rejected).rejects.toThrow('Cannot navigate to invalid URL');
    expect(page.waiting()).toEqual(idle);

    const refused = page.navigate(url);
    socket.receive({ id: 2, result: { frameId: 'frame', loaderId: 'loader', errorText: 'net::ERR_CONNECTION_REFUSED' } });
    socket.receive(load('frame', 'loader')); // Chrome loads its error page
    await expect(refused).rejects.toThrow(`navigation to ${url} failed: net::ERR_CONNECTION_REFUSED`);
    expect(page.waiting()).toEqual(idle);

    const sameDocument = page.navigate(url);
    socket.receive({ id: 3, result: { frameId: 'frame' } });
    await expect(sameDocument).rejects.toThrow(`navigation to ${url} did not start a new document`);
    expect(page.waiting()).toEqual(idle);
  });

  it('gives up at its deadline whether the load or the answer is missing, and leaves nothing waiting', async () => {
    vi.useFakeTimers();
    const { socket, page } = open();

    const noLoad = page.navigate(url, 1000);
    socket.receive({ id: 1, result: { frameId: 'frame', loaderId: 'loader' } });
    vi.advanceTimersByTime(999);
    expect(await stateOf(noLoad)).toBe('pending');
    vi.advanceTimersByTime(1);
    await expect(noLoad).rejects.toThrow(`navigation to ${url} did not load within 1000 ms`);
    expect(page.waiting()).toEqual(idle);
    expect(vi.getTimerCount()).toBe(0);

    const noAnswer = page.navigate(url, 1000);
    socket.receive(load('frame', 'loader'));
    vi.advanceTimersByTime(1000);
    await expect(noAnswer).rejects.toThrow(`navigation to ${url} did not load within 1000 ms`);
    expect(page.waiting()).toEqual(idle);
    expect(vi.getTimerCount()).toBe(0);

    // A navigation that loads in time leaves no timer either.
    const inTime = page.navigate(url, 1000);
    socket.receive({ id: 3, result: { frameId: 'frame', loaderId: 'third' } });
    socket.receive(load('frame', 'third'));
    expect(await stateOf(inTime)).toBe('resolved');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails what is waiting when the socket closes, and refuses commands after that', async () => {
    const { socket, page } = open();
    const going = page.navigate(url);
    const other = page.send('Runtime.evaluate', { expression: '1' });
    socket.drop();
    await expect(going).rejects.toThrow('devtools socket closed');
    await expect(other).rejects.toThrow('devtools socket closed');
    expect(page.waiting()).toEqual(idle);

    // The cleanup a test runs after a lost connection must fail at once, not wait for an answer.
    expect(await stateOf(page.send('Emulation.setCPUThrottlingRate', { rate: 1 }))).toBe('rejected');
    expect(await stateOf(page.navigate(url))).toBe('rejected');
    expect(page.waiting()).toEqual(idle);
    expect(socket.sent.map((message) => message.method)).toEqual(['Page.navigate', 'Runtime.evaluate']);
  });

  it('fails a navigation whose socket closes between the answer and the load', async () => {
    vi.useFakeTimers();
    const { socket, page } = open();
    const going = page.navigate(url);
    socket.receive({ id: 1, result: { frameId: 'frame', loaderId: 'loader' } });
    expect(await stateOf(going)).toBe('pending');
    socket.drop();
    // No clock is advanced: the closed socket ends the wait, not the deadline.
    await expect(going).rejects.toThrow('devtools socket closed');
    expect(page.waiting()).toEqual(idle);
    expect(vi.getTimerCount()).toBe(0);
  });
});

interface Case {
  name: string;
  href: string;
  width: number;
  height: number;
  theme: 'dark' | 'light';
  transparency: 'reduce' | 'no-preference';
  motion?: 'reduce' | 'no-preference';
}

async function show(page: CdpPage, item: Case): Promise<void> {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: item.width,
    height: item.height,
    deviceScaleFactor: 1,
    mobile: item.width < 900,
  });
  page.viewport = { width: item.width, height: item.height };
  await page.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-reduced-transparency', value: item.transparency },
      { name: 'prefers-reduced-motion', value: item.motion ?? 'no-preference' },
    ],
  });
  if (cpuThrottle > 1) await page.send('Emulation.setCPUThrottlingRate', { rate: cpuThrottle });
  await page.navigate(item.href);
  await page.eval(`document.documentElement.dataset.theme = ${JSON.stringify(item.theme === 'light' ? 'light' : '')}`);
  if (item.theme === 'dark') await page.eval(`delete document.documentElement.dataset.theme`);
  if (frameJankMs > 0) {
    await page.eval(`(function jank() {
      const until = performance.now() + ${frameJankMs};
      while (performance.now() < until) {}
      requestAnimationFrame(jank);
    })()`);
  }
  await page.eval(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
  expect(await page.eval(`({ width: innerWidth, mobile: matchMedia('(max-width: 900px)').matches })`),
    `${item.name} CSS viewport`).toEqual({ width: item.width, mobile: item.width <= 900 });
}

// Resolves once every transition in the sheet has finished and the result has
// had two frames to paint. Bounded, so a transition that never ends fails here
// instead of hanging the test.
const settleSource = `async () => {
  const sheet = document.getElementById('ts-mobile-menu-sheet');
  const deadline = performance.now() + 10000;
  for (;;) {
    const active = sheet.getAnimations({ subtree: true })
      .filter((item) => item.playState !== 'finished' && item.playState !== 'idle');
    if (!active.length) break;
    if (performance.now() > deadline) {
      throw new Error('menu sheet transitions did not finish: ' + JSON.stringify(active.map((item) => ({
        property: item.transitionProperty, state: item.playState }))));
    }
    await Promise.race([
      Promise.all(active.map((item) => item.finished.catch(() => undefined))),
      new Promise((resolve) => setTimeout(resolve, 100)),
    ]);
  }
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}`;

async function settle(page: CdpPage): Promise<void> {
  await page.eval(`(${settleSource})()`);
}

async function interruptTransitions(page: CdpPage, property: 'opacity' | 'clip-path', closingFrameStallMs = 0) {
  // Keep the existing slower timeline; native transition sampling below also
  // holds the effect so a starved frame cannot consume its remaining lifetime.
  await page.send('Animation.setPlaybackRate', { playbackRate: 0.1 });
  try {
    return await interruptAtTimelineRate(page, property, closingFrameStallMs);
  } finally {
    await page.send('Animation.setPlaybackRate', { playbackRate: 1 });
  }
}

async function interruptAtTimelineRate(page: CdpPage, property: 'opacity' | 'clip-path', closingFrameStallMs = 0) {
  return page.eval<{ opening: number; closing: number; events: string[] }>(`(async () => {
    const sheet = document.getElementById('ts-mobile-menu-sheet');
    const panel = document.querySelector('.ts-mobile-menu-sheet__panel');
    const property = ${JSON.stringify(property)};
    const closingFrameStallMs = ${closingFrameStallMs};
    const events = [];
    const record = (event) => {
      if (event.target === panel && event.propertyName === property) events.push(event.type);
    };
    for (const type of ['transitionrun', 'transitioncancel']) panel.addEventListener(type, record);
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const paintedIntermediateFrame = async (stallMs = 0) => {
      const deadline = performance.now() + 2000;
      let held = [], animation;
      while (performance.now() < deadline) {
        // Flush the authored class change and acquire its native effects.
        // Holding both layers preserves their shared reveal while it paints.
        getComputedStyle(panel).getPropertyValue(property);
        held = sheet.getAnimations({ subtree: true }).filter((item) =>
          item instanceof CSSTransition && item.transitionProperty === property &&
          item.playState !== 'finished' && item.playState !== 'idle');
        animation = held.find((item) => item.effect.target === panel);
        if (animation) break;
        await frame();
      }
      const failure = () => new Error('No painted in-progress ' + property + ' transition: ' + JSON.stringify({
        events, opacity: getComputedStyle(panel).opacity,
        transition: getComputedStyle(panel).transition,
        animations: panel.getAnimations().map((item) => ({ property: item.transitionProperty,
          state: item.playState, progress: item.effect.getComputedTiming().progress })),
      }));
      if (!animation) throw failure();
      let readinessTimer;
      try {
        for (const item of held) item.pause();
        await Promise.race([
          Promise.all(held.map((item) => item.ready)),
          new Promise((_, reject) => { readinessTimer = setTimeout(() => reject(failure()),
            Math.max(0, deadline - performance.now())); }),
        ]);
        for (const item of held) {
          const duration = item.effect.getTiming().duration;
          if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) throw failure();
          item.currentTime = duration / 2;
        }
        if (stallMs > 0) {
          // Start/paint the closing effect before the same deliberate burst.
          getComputedStyle(panel).clipPath;
          await frame();
          const until = performance.now() + stallMs;
          while (performance.now() < until) {}
        }
        const progress = () => animation.playState === 'paused' ? animation.effect.getComputedTiming().progress : null;
        await frame();
        const before = progress();
        if (before === null || before <= 0 || before >= 1) throw failure();
        // Paint this native interior state, then reverse on the next frame.
        await frame();
        const after = progress();
        if (after !== null && after > 0 && after < 1) return after;
        throw failure();
      } finally {
        clearTimeout(readinessTimer);
        for (const item of held) if (item.playState === 'paused') item.play();
      }
    };
    try {
      await frame();
      sheet.classList.add('is-open');
      const opening = await paintedIntermediateFrame();
      sheet.classList.remove('is-open');
      const closing = await paintedIntermediateFrame(closingFrameStallMs);
      sheet.classList.add('is-open');
      await frame();
      await frame();
      return { opening, closing, events };
    } finally {
      for (const type of ['transitionrun', 'transitioncancel']) panel.removeEventListener(type, record);
    }
  })()`);
}

async function expectMenuContent(page: CdpPage, label: string): Promise<void> {
  const state = await page.eval<{ x: number; y: number; width: number; height: number; hit: boolean }>(`(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const control = document.getElementById('menu-content-control');
    const marker = document.getElementById('menu-content-marker');
    const rect = marker.getBoundingClientRect();
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    return { x, y, width: innerWidth, height: innerHeight,
      hit: rect.width > 0 && rect.height > 0 && control.contains(document.elementFromPoint(x, y)) };
  })()`);
  const inViewport = state.x >= 0 && state.y >= 0 && state.x < state.width && state.y < state.height;
  const pixel = inViewport ? await page.pixel(Math.floor(state.x), Math.floor(state.y)) : [0, 0, 0, 0] as const;
  const painted = Math.hypot(pixel[0] - contentMarker[0], pixel[1] - contentMarker[1], pixel[2] - contentMarker[2]) < 24;
  expect({ hit: state.hit, painted }, label).toEqual({ hit: true, painted: true });
}

async function sheetPaint(page: CdpPage): Promise<{ transparent: boolean; background: string }> {
  const background = await page.eval<string>(`getComputedStyle(document.getElementById('ts-mobile-menu-sheet')).backgroundColor`);
  return { transparent: background === 'rgba(0, 0, 0, 0)', background };
}

async function panelOpacity(page: CdpPage): Promise<number> {
  const value = await page.eval<string>(`getComputedStyle(document.querySelector('.ts-mobile-menu-sheet__panel')).opacity`);
  return Number(value);
}

async function pageColor(page: CdpPage): Promise<'visible' | 'covered'> {
  const pixel = await page.pixel(Math.floor(page.viewport.width / 2), Math.floor(page.viewport.height / 2));
  const distance = Math.hypot(pixel[0] - sentinel[0], pixel[1] - sentinel[1], pixel[2] - sentinel[2]);
  return distance < 24 ? 'visible' : 'covered';
}

function writeFixtures(): { dir: string; authored: string; forcedFallback: string } {
  const dir = mkdtempSync(join(tmpdir(), 'menu-sheet-'));
  const authored = readFileSync(new URL('../../app/globals.css', import.meta.url), 'utf8')
    .replace(/^@tailwind .*;\n/gm, '');
  // This Chromium implements backdrop-filter, so the @supports-not block would
  // not apply. Force that block on without changing its declarations or order.
  const forced = authored.replaceAll(
    '@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))',
    '@media all',
  );
  writeFileSync(join(dir, 'authored.css'), authored);
  writeFileSync(join(dir, 'fallback.css'), forced);
  writeFileSync(join(dir, 'authored.html'), html('authored.css'));
  writeFileSync(join(dir, 'fallback.html'), html('fallback.css'));
  return {
    dir,
    authored: `file://${join(dir, 'authored.html')}`,
    forcedFallback: `file://${join(dir, 'fallback.html')}`,
  };
}

function html(css: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${css}">
<style>
  html, body { margin: 0; height: 100%; background: #ff00aa; }
  #menu-content-control { border: 0; background: transparent; text-align: left; }
  #menu-content-marker { display: block; flex: 0 0 16px; width: 16px; height: 16px; background: #00e5ff; }
</style>
</head>
<body>
<div id="ts-mobile-menu-sheet" class="ts-mobile-menu-sheet">
  <div class="ts-mobile-menu-sheet__frost"></div>
  <div class="ts-mobile-menu-sheet__panel">
    <div class="ts-mobile-menu-sheet__bar"><span>Menu</span></div>
    <div class="ts-mobile-menu-sheet__body">
      <button id="menu-content-control" class="ts-mobile-menu-sheet__item" type="button">
        <span id="menu-content-marker" aria-hidden="true"></span>Live
      </button>
    </div>
  </div>
</div>
</body>
</html>`;
}

function findChrome(): string | null {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const found = spawnSync('which', [name], { encoding: 'utf8' });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
  }
  return null;
}

// Chrome's helper processes can still be writing the profile for a moment
// after the main process exits. A recursive removal that loses that race fails
// with ENOTEMPTY, and fs.rmSync's own retries (tried: maxRetries 10) repeat the
// rmdir without listing the directory again, so the whole removal is retried.
async function removeProfile(dir: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 30) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

class Chrome {
  private constructor(private proc: ChildProcess, private browserWs: string, private profile: string) {}

  static launch(bin: string): Promise<Chrome> {
    const dir = mkdtempSync(join(tmpdir(), 'menu-chrome-'));
    const proc = spawn(bin, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--remote-debugging-port=0',
      `--user-data-dir=${dir}`,
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    return new Promise((resolve, reject) => {
      let buf = '';
      let settled = false;
      // Launch-only listeners; a launched browser's lifetime belongs to close().
      const detach = () => {
        clearTimeout(timer);
        proc.stderr?.off('data', onData);
        proc.off('exit', onExit);
        proc.off('error', onError);
      };
      // One path for a spawn error, an early exit and the deadline: stop the
      // process, wait for it to be gone, then remove its profile. A cleanup
      // failure is reported through the promise, never thrown from a callback.
      const fail = async (error: Error) => {
        if (settled) return;
        settled = true;
        detach();
        // A failed spawn has no pid and never emits exit.
        if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
          const exited = new Promise((done) => proc.once('exit', done));
          proc.kill('SIGKILL');
          await exited;
        }
        try {
          await removeProfile(dir);
        } catch (cleanup) {
          reject(new Error(`${error.message}; removing its profile also failed: ${String(cleanup)}`, { cause: error }));
          return;
        }
        reject(error);
      };
      const onData = (chunk: Buffer) => {
        buf += chunk.toString();
        const match = buf.match(/DevTools listening on (ws:\/\/\S+)/);
        if (!match || settled) return;
        settled = true;
        detach();
        resolve(new Chrome(proc, match[1]!, dir));
      };
      const onExit = (code: number | null) => void fail(new Error(`chrome exited ${code ?? 'null'}`));
      const onError = (error: Error) => void fail(error);
      const timer = setTimeout(() => void fail(new Error('chrome did not open a debugging port within 60s')), 60_000);
      proc.stderr?.on('data', onData);
      proc.on('exit', onExit);
      proc.on('error', onError);
    });
  }

  async page(): Promise<CdpPage> {
    const origin = this.browserWs.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
    const targets = await fetch(`${origin}/json/list`).then((res) => res.json()) as { type: string; webSocketDebuggerUrl: string }[];
    const page = targets.find((target) => target.type === 'page');
    if (!page) throw new Error('chrome has no page');
    return CdpPage.connect(page.webSocketDebuggerUrl);
  }

  async close(): Promise<void> {
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.kill();
      await new Promise((resolve) => this.proc.once('exit', resolve));
    }
    await removeProfile(this.profile);
  }
}

/** What CdpPage needs from a WebSocket; the navigation suite passes a fake one. */
interface CdpSocket {
  readonly readyState: number;
  send(data: string): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
}

/** A debugging socket the test drives by hand. */
class FakeSocket extends EventTarget implements CdpSocket {
  readyState = 1; // WebSocket.OPEN
  sent: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as { id: number; method: string; params: Record<string, unknown> });
  }
  /** Chrome sends a message. */
  receive(message: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
  /** The connection is lost. */
  drop(): void {
    this.readyState = 3; // WebSocket.CLOSED
    this.dispatchEvent(new Event('close'));
  }
}

interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
}

class CdpPage {
  /** The emulated viewport `show()` last applied, in CSS pixels. */
  viewport = { width: 0, height: 0 };
  private id = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  /** One entry per navigation that is waiting: it hears protocol events and the socket's close. */
  private watchers = new Set<{ event(event: CdpEvent): void; closed(error: Error): void }>();

  private constructor(private ws: CdpSocket) {
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(String((event as MessageEvent).data)) as {
        id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string };
      };
      if (message.method) {
        const cdpEvent = { method: message.method, params: message.params ?? {} };
        for (const watcher of [...this.watchers]) watcher.event(cdpEvent);
        return;
      }
      if (!message.id || !this.pending.has(message.id)) return;
      const waiter = this.pending.get(message.id)!;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    // A closed debugging socket answers nothing more and sends no more events:
    // fail every unanswered command and every navigation still waiting for its
    // load now, instead of leaving them to a deadline or to the test's timeout.
    ws.addEventListener('close', () => {
      const error = new Error('devtools socket closed');
      const waiting = [...this.pending.values()];
      this.pending.clear();
      for (const waiter of waiting) waiter.reject(error);
      for (const watcher of [...this.watchers]) watcher.closed(error);
    });
  }

  /** A page on a transport the caller controls, without the enable commands `connect()` sends. */
  static over(socket: CdpSocket): CdpPage {
    return new CdpPage(socket);
  }

  static async connect(url: string): Promise<CdpPage> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error('devtools socket failed')));
    });
    const page = new CdpPage(ws);
    await page.send('Page.enable');
    // navigate() identifies its own load by the lifecycle event's loader id.
    await page.send('Page.setLifecycleEventsEnabled', { enabled: true });
    await page.send('Runtime.enable');
    return page;
  }

  private request(method: string, params: Record<string, unknown> = {}): { id: number; done: Promise<unknown> } {
    const id = ++this.id;
    // A closed socket drops what is sent to it without an error, and no later
    // event would reject the command: refuse it here. The refusal is a rejected
    // promise, not a throw, so callers clean up the same way as for any failure.
    if (this.ws.readyState !== 1) return { id, done: Promise.reject(new Error('devtools socket closed')) };
    const done = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return { id, done };
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.request(method, params).done;
  }

  /** What is still waiting on this page: event listeners and unanswered commands. */
  waiting(): { listeners: number; requests: number } {
    return { listeners: this.watchers.size, requests: this.pending.size };
  }

  // Page.navigate answers when the navigation has started, not when the new
  // document exists, and the old document stays readable until then. So this
  // waits for the load of THIS navigation: the `load` lifecycle event that
  // carries the frame and loader ids the command returned. A load event from
  // any other navigation (an earlier one still in flight, say) does not count.
  // Events are collected from before the command is sent, because the load can
  // arrive before the command's answer. One deadline covers the command and the
  // load together; a socket that closes at any point ends the wait at once. The
  // watcher, the timer and an unanswered command are always dropped, so a
  // failed navigation leaves nothing waiting.
  async navigate(url: string, timeoutMs = 60_000): Promise<void> {
    const loads: Array<{ frameId: unknown; loaderId: unknown }> = [];
    let target: { frameId: string; loaderId: string } | null = null;
    let onLoad: (() => void) | null = null;
    const loaded = () => target !== null
      && loads.some((load) => load.frameId === target!.frameId && load.loaderId === target!.loaderId);
    let onClosed: ((error: Error) => void) | null = null;
    const socketClosed = new Promise<never>((_, reject) => { onClosed = reject; });
    const watcher = {
      event: (event: CdpEvent) => {
        if (event.method !== 'Page.lifecycleEvent' || event.params.name !== 'load') return;
        loads.push({ frameId: event.params.frameId, loaderId: event.params.loaderId });
        if (loaded()) onLoad?.();
      },
      closed: (error: Error) => onClosed?.(error),
    };
    this.watchers.add(watcher);
    const command = this.request('Page.navigate', { url });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        socketClosed,
        (async () => {
          const result = await command.done as { frameId?: string; loaderId?: string; errorText?: string };
          if (result.errorText) throw new Error(`navigation to ${url} failed: ${result.errorText}`);
          if (!result.frameId || !result.loaderId) throw new Error(`navigation to ${url} did not start a new document`);
          target = { frameId: result.frameId, loaderId: result.loaderId };
          if (!loaded()) await new Promise<void>((resolve) => { onLoad = resolve; });
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`navigation to ${url} did not load within ${timeoutMs} ms`)), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      this.watchers.delete(watcher);
      this.pending.delete(command.id);
    }
  }

  async eval<T>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'eval failed');
    }
    return result.result?.value as T;
  }

  async screenshot(path: string): Promise<void> {
    const result = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }) as { data: string };
    writeFileSync(path, Buffer.from(result.data, 'base64'));
  }

  // One composited pixel. Clipping the capture to it gives the same painted
  // result as sampling a full-page screenshot without decoding megabytes of
  // PNG in the test's single CI fork.
  async pixel(x: number, y: number): Promise<[number, number, number, number]> {
    const result = await this.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x, y, width: 1, height: 1, scale: 1 },
    }) as { data: string };
    return decodePng(Buffer.from(result.data, 'base64')).pixel(0, 0);
  }

  wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

function decodePng(buf: Buffer): { width: number; height: number; pixel: (x: number, y: number) => [number, number, number, number] } {
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  let offset = 8;
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    offset += 12 + length;
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`unsupported png ${bitDepth}/${colorType}`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rows: Buffer[] = [];
  let src = 0;
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[src++]!;
    const row = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? row[i - channels]! : 0;
      const up = previous[i]!;
      const upLeft = i >= channels ? previous[i - channels]! : 0;
      const value = raw[src + i]!;
      let decoded = value;
      if (filter === 1) decoded = value + left;
      else if (filter === 2) decoded = value + up;
      else if (filter === 3) decoded = value + Math.floor((left + up) / 2);
      else if (filter === 4) decoded = value + paeth(left, up, upLeft);
      else if (filter !== 0) throw new Error(`png filter ${filter}`);
      row[i] = decoded & 255;
    }
    src += stride;
    rows.push(row);
    previous = row;
  }
  return {
    width,
    height,
    pixel(x, y) {
      const row = rows[y]!;
      const i = x * channels;
      return [row[i]!, row[i + 1]!, row[i + 2]!, channels === 4 ? row[i + 3]! : 255];
    },
  };
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const leftDistance = Math.abs(estimate - left);
  const upDistance = Math.abs(estimate - up);
  const upLeftDistance = Math.abs(estimate - upLeft);
  if (leftDistance <= upDistance && leftDistance <= upLeftDistance) return left;
  if (upDistance <= upLeftDistance) return up;
  return upLeft;
}
