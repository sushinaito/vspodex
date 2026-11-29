// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MobileWatchLayout, MobileWatchBar, MobileWatchPanel } from './_mobile-watch-layout';
import { YouTubeComments } from './_comments';

vi.mock('@/components/header-back-button', () => ({ HeaderBackButton: () => <button>Back</button> }));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn());
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function render(kind: 'live' | 'scheduled' | 'archive' | 'clip', extra = {}) {
  await act(async () => root.render(
    <MobileWatchLayout kind={kind} title="Stream title" channelName="Channel" locale="en" {...extra}>
      <iframe title="Player" />
      <MobileWatchBar />
      <div id="watch-details">Original description</div>
      <MobileWatchPanel name="chat" locale="en"><iframe title="Chat" /></MobileWatchPanel>
      <MobileWatchPanel name="comments" locale="en"><YouTubeComments videoId="abcdefghijk" locale="en" /></MobileWatchPanel>
      <MobileWatchPanel name="monitor" locale="en"><div>Statistics</div></MobileWatchPanel>
    </MobileWatchLayout>,
  ));
}
async function click(label: string) {
  const button = [...host.querySelectorAll('button')].find(el => el.getAttribute('aria-label') === label || el.textContent === label);
  expect(button, label).toBeTruthy();
  await act(async () => button!.click());
}

it.each(['live', 'scheduled'] as const)('keeps %s chat and player mounted while switching the two middle controls', async kind => {
  await render(kind);
  const player = host.querySelector('iframe[title="Player"]');
  const chat = host.querySelector('iframe[title="Chat"]');
  expect(host.querySelector('.mw-tabs')).toBeNull();
  expect([...host.querySelectorAll('.mw-live-tabs button')].map(el => el.textContent)).toEqual(['Chat', 'Monitor']);
  await click('Monitor');
  expect(host.querySelector('article')?.dataset.mobilePanel).toBe('monitor');
  await click('Stream titleVideo details');
  expect(host.querySelector('article')?.dataset.mobileInfo).toBe('open');
  await click('Chat');
  expect(host.querySelector('article')?.dataset.mobileInfo).toBe('closed');
  expect(host.querySelector('iframe[title="Player"]')).toBe(player);
  expect(host.querySelector('iframe[title="Chat"]')).toBe(chat);
  expect(fetch).not.toHaveBeenCalled();
});

it('defaults archives to existing comments without requesting YouTube until explicitly loaded', async () => {
  await render('archive');
  expect(host.querySelector('article')?.dataset.mobilePanel).toBe('comments');
  expect([...host.querySelectorAll('.mw-tabs button')].map(el => el.textContent)).toEqual(['YouTube comments', 'Clips', 'Monitor']);
  await click('Clips');
  await click('YouTube comments');
  expect(fetch).not.toHaveBeenCalled();
});

it('opens the details instead of an empty tab row when an archive has no panels', async () => {
  await render('archive', { hasComments: false, hasMonitor: false, hasClips: false });
  expect(host.querySelector('.mw-tabs')).toBeNull();
  expect(host.querySelector('article')?.dataset.mobileInfo).toBe('open');
});

it('keeps an external live page to the chat tab alone', async () => {
  await render('live', { hasComments: false, hasMonitor: false, hasClips: false });
  expect([...host.querySelectorAll('.mw-live-tabs button')].map(el => el.textContent)).toEqual(['Chat']);
  expect(host.querySelector('article')?.dataset.mobilePanel).toBe('chat');
  expect(host.querySelector('article')?.dataset.mobileInfo).toBe('closed');
});

it('honors disabled comments and missing source, and resizes Shorts without replacing the player', async () => {
  await render('clip', { hasComments: false, hasSource: false, isShort: true });
  const player = host.querySelector('iframe[title="Player"]');
  expect([...host.querySelectorAll('.mw-tabs button')].map(el => el.textContent)).toEqual(['Clips']);
  expect(host.querySelector('article')?.dataset.shortPlayer).toBe('portrait');
  await click('Compact player');
  expect(host.querySelector('article')?.dataset.shortPlayer).toBe('compact');
  expect(host.querySelector('iframe[title="Player"]')).toBe(player);
  expect(fetch).not.toHaveBeenCalled();
});

it('places the Back button in .mw-heading above the player instead of inside .mw-bar', async () => {
  await render('live');
  const headingBack = [...(host.querySelectorAll('.mw-heading button'))].find((el) => el.textContent === 'Back');
  const barBack = [...(host.querySelectorAll('.mw-bar button'))].find((el) => el.textContent === 'Back');
  expect(headingBack).toBeTruthy();
  expect(barBack).toBeUndefined();
});
