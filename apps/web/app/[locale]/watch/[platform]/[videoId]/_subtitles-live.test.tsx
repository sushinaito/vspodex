// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let playerSeconds = 1;
// A playing player's clock moves between two readings. Tests set `playerSeconds` by hand, so
// "playing" adds a drift far below a millisecond per reading: enough for the rail to see the
// clock move, too small to change which line is on screen.
let playing = true;
let reads = 0;
vi.mock('./_player-time', () => ({
  getCurrentPlayerTime: () => (playing ? playerSeconds + (reads += 1) * 1e-9 : playerSeconds),
}));
vi.mock('@/components/i18n-provider', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/actions/subtitles', () => ({ acknowledgeAiSubtitleNoticeAction: vi.fn() }));
vi.mock('./_subtitle-feedback', () => ({ SubtitleFeedbackDialog: () => null }));
vi.mock('./_subtitle-fit', () => ({ fitSubtitleLines: vi.fn() }));
const trackUsage = vi.fn();
vi.mock('@/lib/usage/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/usage/client')>()),
  trackUsage: (...a: unknown[]) => trackUsage(...a),
}));
import { writeUiPrefs } from '@/lib/preferences/ui-prefs';
import { LIVE_HIDDEN_GRACE_MS, LIVE_PAUSE_GRACE_MS } from '@/lib/subtitles/live-attention';
import { SubtitleStrip } from './_subtitles';

// Failure modes: the poll loop (reading cues through a ref) stops showing an archive
// track's lines; live mode also hits /api/subtitles; live mode opens the socket (and so
// starts a paid run) before the viewer asks for it, or keeps it open after they hide the
// rail; a live line never reaches the rail, or its translation never replaces the JA-only
// line; each live line restarts the poll loop and re-sends 'attempted'; a refusal by the
// hub is retried at once, or forever; a retry scheduled before the 20-minute cutoff, or a
// timer that fires late (a suspended tab), still connects after it; a page nobody is watching
// (player never started, paused and left, tab in the background) keeps the socket open and so
// keeps a paid run going; a short pause tears the feed down; lines are lost across a pause; the
// strip is given another stream and opens its socket on the strength of the first one's player; the
// browser freezes the page (a sleeping tab) before the grace ends, so no timer ever closes the socket.

class FakeSocket {
  static last: FakeSocket | null = null;
  static openedAt: number[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeSocket.last = this;
    FakeSocket.openedAt.push(Date.now());
  }
  close() {
    this.closed = true;
  }
  emit(o: unknown) {
    this.onmessage?.({ data: JSON.stringify(o) });
  }
}

let tabVisible = true;
let host: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();
beforeEach(() => {
  // `performance` too: the rail times the viewer's attention on the monotonic clock.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('WebSocket', FakeSocket);
  fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({ revision: 'r', cues: [{ s: 0, e: 5000, zh: 'first', ja: '一' }] }) });
  vi.stubGlobal('fetch', fetchMock);
  trackUsage.mockReset();
  FakeSocket.last = null;
  FakeSocket.openedAt = [];
  playerSeconds = 1;
  playing = true;
  reads = 0;
  tabVisible = true;
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (tabVisible ? 'visible' : 'hidden'));
  localStorage.clear();
  writeUiPrefs({ watchSubtitles: 'on' });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const zh = () => host.querySelector('.ts-watch-subs__zh')?.textContent?.trim() ?? null;
const ja = () => host.querySelector('.ts-watch-subs__ja')?.textContent?.trim() ?? null;
// Time passes one second per act(), so React commits what each second's timers did, as a browser
// would. (One act() over a long wait batches every state change in it: a state that came and went
// inside the wait, such as "watching" for two minutes, would never be committed, and a socket it
// should have opened would never be seen.)
const tick = async (ms: number) => {
  for (let left = ms; left > 0; left -= 1000) {
    const step = Math.min(1000, left);
    await act(async () => { await vi.advanceTimersByTimeAsync(step); });
  }
};

it('shows an archive track line at the player time', async () => {
  await act(async () => { root.render(<SubtitleStrip platform="youtube" videoId="demo" signedIn noticeAcknowledged />); });
  await tick(600);
  expect(fetchMock).toHaveBeenCalledWith('/api/subtitles/youtube/demo');
  expect(zh()).toBe('first');
});

const LIVE = '/api/live-subs/youtube/live1';
const status = () => host.querySelector('.ts-watch-subs__status')?.textContent?.trim() ?? null;
const click = (selector: string) => act(async () => {
  host.querySelector(selector)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
});
const mountLive = async (socket = LIVE) => {
  await act(async () => {
    root.render(<SubtitleStrip platform="youtube" videoId="live1" signedIn noticeAcknowledged liveSocket={socket} />);
  });
  await tick(100);
};
/** Press the button, then give the rail two readings of the (playing) player clock. */
const turnOn = async () => {
  await click('.ts-watch-subs__toggle--enable');
  await tick(600);
};

it('live mode waits for the viewer: no socket and no /api/subtitles until the button is pressed, even with subtitles set to start on', async () => {
  await mountLive();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(FakeSocket.openedAt).toHaveLength(0);
  expect(host.querySelector('.ts-watch-subs__toggle--enable')?.textContent).toBe('watch.liveSubsEnable');
  await turnOn();
  expect(FakeSocket.openedAt).toHaveLength(1);
  expect(FakeSocket.last!.url).toBe(`ws://${location.host}/api/live-subs/youtube/live1`);
  expect(status()).toBe('watch.liveSubsConnecting');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('an absolute socket address (local development) is used as given', async () => {
  await mountLive('ws://localhost:8799/api/live-subs/youtube/live1');
  await turnOn();
  expect(FakeSocket.last!.url).toBe('ws://localhost:8799/api/live-subs/youtube/live1');
});

it('shows the hub state, then live lines from their arrival, with one usage attempt', async () => {
  await mountLive();
  await turnOn();
  const ws = FakeSocket.last!;
  act(() => ws.onopen?.());
  await act(async () => ws.emit({ type: 'state', state: 'starting' }));
  expect(status()).toBe('watch.liveSubsStarting');
  await act(async () => ws.emit({ type: 'state', state: 'live' }));
  expect(status()).toBe('watch.liveSubsWaiting');

  // Spoken at 2.0–4.0 s; the player is already at 9 s when the line arrives.
  playerSeconds = 9;
  await act(async () => ws.emit({ type: 'cue-ja', seq: 1, s: 2000, e: 4000, ja: 'こんにちは' }));
  await tick(300);
  expect(ja()).toBe('こんにちは');
  expect(zh()).toBe('');
  expect(status()).toBeNull();

  playerSeconds = 10;
  await act(async () => ws.emit({ type: 'cue', seq: 1, s: 2000, e: 4000, ja: 'こんにちは', zh: '你好' }));
  await tick(300);
  expect(zh()).toBe('你好');

  // More lines must not restart the poll loop (one 'attempted' per activation).
  for (let k = 2; k < 6; k += 1) {
    await act(async () => ws.emit({ type: 'cue', seq: k, s: k * 3000, e: k * 3000 + 2000, ja: `j${k}`, zh: `z${k}` }));
    await tick(300);
  }
  expect(trackUsage.mock.calls.filter((c) => c[1] === 'attempted')).toHaveLength(1);
  // Between lines the rail is blank, not a status message.
  playerSeconds = 500;
  await tick(300);
  expect(status()).toBeNull();
  expect(host.querySelector('.ts-watch-subs__tag')?.textContent).toBe('watch.liveSubsLabel');
});

it('hiding the rail closes the socket, so the run can stop; turning it on again reconnects', async () => {
  await mountLive();
  await turnOn();
  const first = FakeSocket.last!;
  act(() => first.onopen?.());
  await act(async () => first.emit({ type: 'state', state: 'live' }));
  await click('button[aria-label="watch.subsHide"]');
  expect(first.closed).toBe(true);
  // The closed socket's late events start nothing.
  act(() => first.onclose?.({ code: 1000 }));
  await tick(120_000);
  expect(FakeSocket.openedAt).toHaveLength(1);
  await turnOn();
  expect(FakeSocket.openedAt).toHaveLength(2);
});

it.each([
  ['ended', 'watch.liveSubsEnded'],
  ['budget', 'watch.liveSubsBudget'],
  ['off', 'watch.liveSubsOff'],
  ['ineligible', 'watch.liveSubsOff'],
])('a final refusal (%s) is shown and never retried', async (state, text) => {
  await mountLive();
  await turnOn();
  const ws = FakeSocket.last!;
  act(() => ws.onopen?.());
  await act(async () => ws.emit({ type: 'state', state }));
  expect(status()).toBe(text);
  expect(ws.closed).toBe(true);
  act(() => ws.onclose?.({ code: 1000 }));
  await tick(30 * 60_000);
  expect(FakeSocket.openedAt).toHaveLength(1);
});

it.each([
  ['busy', 'watch.liveSubsBusy'],
  ['unavailable', 'watch.liveSubsUnavailable'],
])('a temporary refusal (%s) is shown and retried slowly, and the retries stop after 20 minutes', async (state, text) => {
  const t0 = Date.now();
  await mountLive();
  await turnOn();
  let ws = FakeSocket.last!;
  act(() => ws.onopen?.());
  await act(async () => ws.emit({ type: 'state', state }));
  expect(status()).toBe(text);
  expect(ws.closed).toBe(true);
  // Not before 30 s.
  await tick(29_000);
  expect(FakeSocket.openedAt).toHaveLength(1);
  await tick(2_000);
  expect(FakeSocket.openedAt).toHaveLength(2);
  // The hub keeps refusing: the message stays, and the page stops asking after 20 minutes.
  for (let k = 0; k < 60; k += 1) {
    if (FakeSocket.last !== ws) {
      ws = FakeSocket.last!;
      act(() => ws.onopen?.());
      await act(async () => ws.emit({ type: 'state', state }));
    }
    await tick(60_000);
  }
  expect(FakeSocket.openedAt.length).toBeGreaterThan(5);
  expect(FakeSocket.openedAt.length).toBeLessThan(25);
  expect(Math.max(...FakeSocket.openedAt) - t0).toBeLessThan(20 * 60_000 + 1_000);
  expect(status()).toBe('watch.liveSubsGaveUp');
});

it('a close code alone (no state frame seen) is read the same way', async () => {
  await mountLive();
  await turnOn();
  const ws = FakeSocket.last!;
  act(() => ws.onopen?.());
  act(() => ws.onclose?.({ code: 4410 }));
  expect(status()).toBe('watch.liveSubsEnded');
  await tick(30 * 60_000);
  expect(FakeSocket.openedAt).toHaveLength(1);
});

it('a dropped connection during a run reconnects quickly and keeps the lines already shown', async () => {
  await mountLive();
  await turnOn();
  const ws = FakeSocket.last!;
  act(() => ws.onopen?.());
  await act(async () => ws.emit({ type: 'state', state: 'live' }));
  playerSeconds = 9;
  await act(async () => ws.emit({ type: 'cue', seq: 1, s: 2000, e: 4000, ja: 'こんにちは', zh: '你好' }));
  await tick(300);
  expect(zh()).toBe('你好');
  act(() => ws.onclose?.({ code: 1006 }));
  await tick(5_100);
  expect(FakeSocket.openedAt).toHaveLength(2);
});

it('a line that has left the screen does not come back when the next line arrives (player behind the live edge)', async () => {
  await mountLive();
  await turnOn();
  const ws = FakeSocket.last!;
  act(() => ws.onopen?.());
  await act(async () => ws.emit({ type: 'state', state: 'live' }));
  // The player runs 3 s behind the speech, so lines arrive before their moment.
  playerSeconds = 1;
  await act(async () => ws.emit({ type: 'cue', seq: 1, s: 2000, e: 4000, ja: '一行目', zh: '第一行' }));
  playerSeconds = 2.5;
  await tick(300);
  expect(zh()).toBe('第一行');
  playerSeconds = 6;
  await tick(300);
  expect(zh()).toBe('');
  // The next line arrives 2 s before it is spoken. Until then the rail stays blank.
  playerSeconds = 7;
  await act(async () => ws.emit({ type: 'cue', seq: 2, s: 9000, e: 10000, ja: '二行目', zh: '第二行' }));
  await tick(300);
  expect(zh()).toBe('');
  playerSeconds = 8.5;
  await tick(300);
  expect(zh()).toBe('');
  playerSeconds = 9.2;
  await tick(300);
  expect(zh()).toBe('第二行');
});

it('a long quiet stretch on a healthy connection does not use up the retry window: a drop after it reconnects', async () => {
  await mountLive();
  await turnOn();
  const ws = FakeSocket.last!;
  act(() => ws.onopen?.());
  await act(async () => ws.emit({ type: 'state', state: 'live' }));
  // The streamer says nothing for 25 minutes; the connection stays up.
  await tick(25 * 60_000);
  expect(FakeSocket.openedAt).toHaveLength(1);
  act(() => ws.onclose?.({ code: 1006 }));
  expect(status()).toBe('watch.liveSubsConnecting');
  await tick(5_100);
  expect(FakeSocket.openedAt).toHaveLength(2);
  // The outage clock started at the drop: retries go on for 20 minutes from there, then stop.
  const droppedAt = Date.now() - 5_100;
  let handled = 1;
  for (let k = 0; k < 40; k += 1) {
    while (handled < FakeSocket.openedAt.length) {
      handled += 1;
      act(() => FakeSocket.last!.onclose?.({ code: 1006 }));
    }
    await tick(60_000);
  }
  expect(Math.max(...FakeSocket.openedAt) - droppedAt).toBeLessThan(20 * 60_000);
  expect(Math.max(...FakeSocket.openedAt) - droppedAt).toBeGreaterThan(15 * 60_000);
  expect(status()).toBe('watch.liveSubsGaveUp');
});

it('makes no connection attempt after 20 minutes of failed handshakes', async () => {
  const t0 = Date.now();
  await mountLive();
  await turnOn();
  let handled = 0;
  for (let k = 0; k < 40; k += 1) {
    // Every attempt fails at the handshake: closed, never opened.
    while (handled < FakeSocket.openedAt.length) {
      handled += 1;
      act(() => FakeSocket.last!.onclose?.({ code: 1006 }));
    }
    await tick(60_000);
  }
  expect(FakeSocket.openedAt.length).toBeGreaterThan(10);
  expect(Math.max(...FakeSocket.openedAt) - t0).toBeLessThan(20 * 60_000);
  expect(status()).toBe('watch.liveSubsGaveUp');
});

it('does not connect when a pending retry fires long after the cutoff', async () => {
  await mountLive();
  await turnOn();
  act(() => FakeSocket.last!.onclose?.({ code: 1006 }));
  expect(FakeSocket.openedAt).toHaveLength(1);
  // The tab sleeps for an hour; its 5 s retry timer runs only on wake.
  vi.setSystemTime(Date.now() + 60 * 60_000);
  await tick(5_000);
  expect(FakeSocket.openedAt).toHaveLength(1);
});

it('with the player not started, turning live subtitles on says so and opens no socket; it connects when the player plays', async () => {
  playing = false;
  await mountLive();
  await turnOn();
  await tick(10 * 60_000);
  expect(FakeSocket.openedAt).toHaveLength(0);
  expect(status()).toBe('watch.liveSubsPlayToStart');
  playing = true;
  await tick(600);
  expect(FakeSocket.openedAt).toHaveLength(1);
  expect(status()).toBe('watch.liveSubsConnecting');
});

it('a short pause keeps the feed; a pause longer than the grace closes the socket and says so; playing again reconnects and earlier lines are kept', async () => {
  await mountLive();
  await turnOn();
  const first = FakeSocket.last!;
  act(() => first.onopen?.());
  await act(async () => first.emit({ type: 'state', state: 'live' }));
  playerSeconds = 9;
  await act(async () => first.emit({ type: 'cue', seq: 1, s: 2000, e: 4000, ja: 'こんにちは', zh: '你好' }));
  await tick(300);
  expect(zh()).toBe('你好');

  // Paused on that line: it stays on screen, and the socket stays open inside the grace.
  playing = false;
  await tick(LIVE_PAUSE_GRACE_MS - 5_000);
  expect(first.closed).toBe(false);
  expect(zh()).toBe('你好');
  // Played on to a moment with no line, then paused and left.
  playing = true;
  playerSeconds = 20;
  await tick(600);
  expect(first.closed).toBe(false);
  expect(FakeSocket.openedAt).toHaveLength(1);
  playing = false;
  await tick(LIVE_PAUSE_GRACE_MS + 5_000);
  expect(first.closed).toBe(true);
  // The rail says why nothing is coming.
  expect(status()).toBe('watch.liveSubsPaused');
  // The closed socket's late close starts nothing, and nothing reconnects while paused.
  act(() => first.onclose?.({ code: 1000 }));
  await tick(30 * 60_000);
  expect(FakeSocket.openedAt).toHaveLength(1);
  expect(status()).toBe('watch.liveSubsPaused');

  playing = true;
  await tick(600);
  expect(FakeSocket.openedAt).toHaveLength(2);
  const second = FakeSocket.last!;
  act(() => second.onopen?.());
  await act(async () => second.emit({ type: 'state', state: 'live' }));
  await act(async () => second.emit({ type: 'cue', seq: 1, s: 19_000, e: 20_500, ja: 'ただいま', zh: '我回來了' }));
  await tick(300);
  expect(zh()).toBe('我回來了');
  // The line from before the pause is still in the track.
  playerSeconds = 9.2;
  await tick(300);
  expect(zh()).toBe('你好');
});

it('a tab left in the background closes the socket after the grace even though the player plays; coming back reconnects', async () => {
  await mountLive();
  await turnOn();
  const first = FakeSocket.last!;
  act(() => first.onopen?.());
  await act(async () => first.emit({ type: 'state', state: 'live' }));
  tabVisible = false;
  await tick(LIVE_HIDDEN_GRACE_MS - 5_000);
  expect(first.closed).toBe(false);
  await tick(10_000);
  expect(first.closed).toBe(true);
  await tick(30 * 60_000);
  expect(FakeSocket.openedAt).toHaveLength(1);
  tabVisible = true;
  await tick(600);
  expect(FakeSocket.openedAt).toHaveLength(2);
});

it('a final refusal stays on screen when the player then stops (a stream that ended)', async () => {
  await mountLive();
  await turnOn();
  const ws = FakeSocket.last!;
  act(() => ws.onopen?.());
  await act(async () => ws.emit({ type: 'state', state: 'ended' }));
  expect(status()).toBe('watch.liveSubsEnded');
  playing = false;
  await tick(LIVE_PAUSE_GRACE_MS + 10_000);
  expect(status()).toBe('watch.liveSubsEnded');
  expect(FakeSocket.openedAt).toHaveLength(1);
});

const showLive2 = () => act(async () => {
  root.render(<SubtitleStrip platform="youtube" videoId="live2" signedIn noticeAcknowledged liveSocket="/api/live-subs/youtube/live2" />);
});
const enableButton = () => host.querySelector('.ts-watch-subs__toggle--enable');

it('given another live stream, the strip starts over: nothing of the first stream is left, and nothing connects until the button is pressed and that player plays', async () => {
  await mountLive();
  await turnOn();
  const first = FakeSocket.last!;
  act(() => first.onopen?.());
  await act(async () => first.emit({ type: 'state', state: 'live' }));
  expect(first.url).toContain('/youtube/live1');

  // The same strip now shows a second live stream. Its player has not been started, and its clock
  // reads another (still) value than the first stream's last reading.
  playing = false;
  playerSeconds = 300;
  await showLive2();
  expect(first.closed).toBe(true);
  // Live subtitles never start by themselves: the second stream is back at its button.
  expect(enableButton()?.textContent).toBe('watch.liveSubsEnable');
  // Even a playing player opens nothing before the button is pressed.
  playing = true;
  await tick(10 * 60_000);
  expect(FakeSocket.openedAt).toHaveLength(1);

  playing = false;
  await turnOn();
  await tick(10 * 60_000);
  expect(FakeSocket.openedAt).toHaveLength(1);
  expect(status()).toBe('watch.liveSubsPlayToStart');
  playing = true;
  await tick(600);
  expect(FakeSocket.openedAt).toHaveLength(2);
  expect(FakeSocket.last!.url).toContain('/youtube/live2');
});

it('a refusal of the first stream is not shown for the second', async () => {
  await mountLive();
  await turnOn();
  const first = FakeSocket.last!;
  act(() => first.onopen?.());
  await act(async () => first.emit({ type: 'state', state: 'ended' }));
  expect(status()).toBe('watch.liveSubsEnded');

  playing = false;
  await showLive2();
  expect(status()).toBeNull();
  await turnOn();
  expect(status()).toBe('watch.liveSubsPlayToStart');
  expect(FakeSocket.openedAt).toHaveLength(1);
});

it('a line of the first stream is not shown for the second, even where the second player stands inside it', async () => {
  await mountLive();
  await turnOn();
  const first = FakeSocket.last!;
  act(() => first.onopen?.());
  await act(async () => first.emit({ type: 'state', state: 'live' }));
  playerSeconds = 9;
  await act(async () => first.emit({ type: 'cue', seq: 1, s: 2000, e: 4000, ja: 'こんにちは', zh: '你好' }));
  await tick(300);
  expect(zh()).toBe('你好');

  // The second stream's player stands still at the very time the first stream's line was shown.
  playing = false;
  await showLive2();
  expect(zh()).toBeNull();
  await turnOn();
  await tick(2_000);
  expect(zh()).not.toBe('你好');
  expect(ja()).not.toBe('こんにちは');
  expect(status()).toBe('watch.liveSubsPlayToStart');
});

it('an archive strip given another archive is the same strip as before: it keeps its on/off choice and loads the new track', async () => {
  await act(async () => { root.render(<SubtitleStrip platform="youtube" videoId="demo" signedIn noticeAcknowledged />); });
  await tick(600);
  expect(zh()).toBe('first');
  // Turned off by hand, against the "start on" preference: that choice belongs to the strip.
  await click('button[aria-label="watch.subsHide"]');
  expect(enableButton()).not.toBeNull();
  fetchMock.mockClear();
  await act(async () => { root.render(<SubtitleStrip platform="youtube" videoId="demo2" signedIn noticeAcknowledged />); });
  await tick(600);
  expect(fetchMock).toHaveBeenCalledWith('/api/subtitles/youtube/demo2');
  expect(enableButton()).not.toBeNull();
  expect(FakeSocket.openedAt).toHaveLength(0);
});

it('a page frozen after the background grace already closed the socket still starts over: a little unseen playback before the freeze does not reopen it', async () => {
  await mountLive();
  await turnOn();
  const first = FakeSocket.last!;
  act(() => first.onopen?.());
  await act(async () => first.emit({ type: 'state', state: 'live' }));
  // In the background, still playing: the grace runs out and the socket closes.
  tabVisible = false;
  await tick(LIVE_HIDDEN_GRACE_MS + 5_000);
  expect(first.closed).toBe(true);
  // The player moves a little more, unseen by any reading, and the browser freezes the page (which
  // pauses the player). No timer runs between the two.
  playing = false;
  playerSeconds += 0.1;
  act(() => { document.dispatchEvent(new Event('freeze')); });
  // Restored to the foreground, player still paused: that last bit of movement is not playback.
  tabVisible = true;
  await tick(5 * 60_000);
  expect(FakeSocket.openedAt).toHaveLength(1);
  playing = true;
  await tick(600);
  expect(FakeSocket.openedAt).toHaveLength(2);
});

it.each([
  ['freeze', () => document.dispatchEvent(new Event('freeze'))],
  ['pagehide', () => window.dispatchEvent(new Event('pagehide'))],
])('a page the browser is about to stop (%s) lets go of the socket at once, with no timer; afterwards it reconnects only when the player is seen playing again', async (_name, stopPage) => {
  await mountLive();
  await turnOn();
  const first = FakeSocket.last!;
  act(() => first.onopen?.());
  await act(async () => first.emit({ type: 'state', state: 'live' }));

  // Paused and sent to the background; the browser freezes the page well inside the grace.
  playing = false;
  await tick(5_000);
  expect(first.closed).toBe(false);
  // No timer is advanced here: a frozen page runs none.
  act(() => { stopPage(); });
  expect(first.closed).toBe(true);

  // Back, still paused: nothing reconnects, however long.
  await tick(10 * 60_000);
  expect(FakeSocket.openedAt).toHaveLength(1);
  playing = true;
  await tick(600);
  expect(FakeSocket.openedAt).toHaveLength(2);
});

it('a page the browser stops while a retry is waiting does not reconnect from that retry', async () => {
  await mountLive();
  await turnOn();
  const first = FakeSocket.last!;
  act(() => first.onopen?.());
  await act(async () => first.emit({ type: 'state', state: 'unavailable' }));
  expect(status()).toBe('watch.liveSubsUnavailable');
  // A slow retry is now scheduled (30 s). The page is frozen before it fires.
  act(() => { document.dispatchEvent(new Event('freeze')); });
  playing = false;
  await tick(5 * 60_000);
  expect(FakeSocket.openedAt).toHaveLength(1);
});
