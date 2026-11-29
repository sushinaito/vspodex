// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('./_player-time', () => ({ getCurrentPlayerTime: () => 1 }));
vi.mock('@/components/i18n-provider', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/actions/subtitles', () => ({ acknowledgeAiSubtitleNoticeAction: vi.fn() }));
vi.mock('./_subtitle-feedback', () => ({ SubtitleFeedbackDialog: () => null }));
vi.mock('./_subtitle-fit', () => ({ fitSubtitleLines: vi.fn() }));
import { writeUiPrefs, type WatchDefault } from '@/lib/preferences/ui-prefs';
import { SubtitleStrip } from './_subtitles';

// The settings page's "Translated subtitles" default versus the remembered
// last choice (`ts-watch-subs-on`). The accuracy notice is never skipped.
const ON_KEY = 'ts-watch-subs-on';
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ revision: 'r', cues: [
    { s: 0, e: 5000, zh: 'first', ja: '一' },
  ] }) }));
  localStorage.clear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});
async function mount(acknowledged: boolean) {
  await act(async () => { root.render(<SubtitleStrip platform="youtube" videoId="demo" signedIn noticeAcknowledged={acknowledged} />); });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  return host.querySelector('.ts-watch-subs__lines') !== null;
}

it.each<[WatchDefault, string | null, boolean]>([
  ['last', '1', true],
  ['last', null, false],
  ['on', null, true],
  ['on', '0', true],
  ['off', '1', false],
])('default %s with remembered %s starts enabled=%s', async (watchSubtitles, remembered, enabled) => {
  writeUiPrefs({ watchSubtitles });
  if (remembered !== null) localStorage.setItem(ON_KEY, remembered);
  expect(await mount(true)).toBe(enabled);
});

it('never turns subtitles on before the accuracy notice was accepted', async () => {
  writeUiPrefs({ watchSubtitles: 'on' });
  expect(await mount(false)).toBe(false);
  const enableBtn = host.querySelector('.ts-watch-subs__toggle--enable');
  expect(enableBtn).not.toBeNull();
  expect(enableBtn?.querySelector('svg')).not.toBeNull();
  expect(host.querySelector('.ts-watch-subs__prompt')?.textContent).toBe('watch.subsPrompt');
});

// The anonymous acknowledgement of the accuracy notice lasts the browser
// session only; permanent suppression is what signing in buys
// (see _subtitle-notice.tsx). A later visit must ask again.
async function mountAnonymous() {
  await act(async () => { root.render(<SubtitleStrip platform="youtube" videoId="demo" signedIn={false} noticeAcknowledged={false} />); });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  return host.querySelector('.ts-watch-subs__lines') !== null;
}

it('keeps an anonymous notice acknowledgement in sessionStorage only', async () => {
  sessionStorage.clear();
  expect(await mountAnonymous()).toBe(false);
  await act(async () => host.querySelector<HTMLButtonElement>('.ts-watch-subs__toggle--enable')!.click());
  await act(async () => document.querySelector<HTMLButtonElement>('.ts-subs-notice__btn--primary')!.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(sessionStorage.getItem('ts-watch-subs-ack')).toBe('1');
  expect(Object.keys(localStorage).filter((key) => key.startsWith('ts-watch-subs-ack'))).toEqual([]);
  sessionStorage.clear();
});

it('asks an anonymous viewer again in a new browser session', async () => {
  sessionStorage.clear();
  writeUiPrefs({ watchSubtitles: 'on' });
  // Whatever an earlier build left in localStorage must not skip the notice.
  localStorage.setItem('ts-watch-subs-ack:v1', JSON.stringify({ ackedAt: Date.now() }));
  expect(await mountAnonymous()).toBe(false);
});
