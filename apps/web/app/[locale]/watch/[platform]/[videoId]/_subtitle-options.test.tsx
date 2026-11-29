// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
const clock = vi.hoisted(() => ({ time: 1 }));
vi.mock('./_player-time', () => ({ getCurrentPlayerTime: () => clock.time }));
vi.mock('@/components/i18n-provider', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/actions/subtitles', () => ({ acknowledgeAiSubtitleNoticeAction: vi.fn() }));
vi.mock('./_subtitle-feedback', () => ({ SubtitleFeedbackDialog: ({ cue }: { cue: { s: number; e: number; zh: string } }) => <output data-feedback>{JSON.stringify(cue)}</output> }));
vi.mock('./_subtitle-fit', () => ({ fitSubtitleLines: vi.fn() }));
import { SubtitleStrip } from './_subtitles';
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
afterEach(async () => { await act(() => root?.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); });
describe('mobile subtitle report', () => {
  it('freezes the original cue and its raw end when options open while playback advances', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ revision: 'revision-a', cues: [
      { s: 0, e: 1200, zh: 'first', ja: '一' }, { s: 10000, e: 12000, zh: 'second', ja: '二' },
    ] }) }));
    localStorage.setItem('ts-watch-subs-on', '1');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => { root.render(<SubtitleStrip platform="youtube" videoId="demo" signedIn noticeAcknowledged />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await act(() => { host.querySelector<HTMLButtonElement>('.ts-watch-subs__more')!.click(); });
    clock.time = 11;
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(host.querySelector('.ts-watch-subs__zh')?.textContent).toBe('second');
    await act(() => { Array.from(document.querySelectorAll<HTMLButtonElement>('.ts-subs-options > button')).find((button) => button.textContent?.includes('watch.subsFeedbackReport'))!.click(); });
    const report = JSON.parse(host.querySelector('[data-feedback]')!.textContent!);
    expect(report).toMatchObject({ s: 0, e: 1200, zh: 'first' });
  });
});
