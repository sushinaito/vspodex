// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('./_player-time', () => ({ getCurrentPlayerTime: () => 1 }));
vi.mock('@/components/i18n-provider', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/actions/subtitles', () => ({ acknowledgeAiSubtitleNoticeAction: vi.fn() }));
vi.mock('./_subtitle-feedback', () => ({ SubtitleFeedbackDialog: () => null }));
vi.mock('./_subtitle-fit', () => ({ fitSubtitleLines: vi.fn() }));
import { SubtitleStrip } from './_subtitles';

// The pipeline pill while no track exists. Failure modes, written before the fix:
// - a job the page already shows as pending/processing turns into a row the
//   route answers 'none' for (a solo stream re-stamped 'waiting', or a row the
//   runner cleared): the pill stays up for good and nothing polls again;
// - the pill keeps polling after 'none' (it must stop: nothing is coming).
let host: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
const reply = (body: object) => ({ ok: true, json: async () => body });
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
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
const pill = () => host.querySelector('.ts-watch-subs__pill')?.textContent ?? null;

it.each([
  ['processing', { videoId: 'demo', status: 'processing', stage: 'asr', pct: 40 }, 'watch.subsProcessing'],
  ['pending', { videoId: 'demo', status: 'pending', stage: 'queued', pct: null }, 'watch.subsPending'],
])('clears a %s pill once the route answers none, and stops polling', async (_name, first, label) => {
  fetchMock.mockResolvedValueOnce(reply(first)).mockResolvedValue(reply({ videoId: 'demo', status: 'none' }));
  await act(async () => { root.render(<SubtitleStrip platform="youtube" videoId="demo" signedIn noticeAcknowledged />); });
  expect(pill()).toContain(label);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(pill()).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('keeps the pill through a failed poll', async () => {
  fetchMock.mockResolvedValueOnce(reply({ videoId: 'demo', status: 'processing', stage: 'asr', pct: 40 }))
    .mockResolvedValueOnce({ ok: false, json: async () => ({}) });
  await act(async () => { root.render(<SubtitleStrip platform="youtube" videoId="demo" signedIn noticeAcknowledged />); });
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(pill()).toContain('watch.subsProcessing');
});
