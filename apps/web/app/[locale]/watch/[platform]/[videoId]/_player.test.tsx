// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { STREAM_STATUS_EVENT, STREAM_VIEWERS_EVENT } from '@/components/stream-live-state';
import type { YouTubeIframePlayer, YouTubePlayerConstructorOptions } from '@/lib/youtube/iframe-api';
import { Player } from './_player';

vi.mock('./_description', () => ({ SEEK_EVENT: 'tsubaki:seek' }));
vi.mock('@/lib/youtube/iframe-api', () => ({
  loadYouTubeIframeApi: async () => ({ Player: MockYouTubePlayer }),
}));

// Keep React's real state, memo, layout effects, host DOM and teardown. Only
// replace the third-party SDK; jsdom does not load iframe subresources.
class MockYouTubePlayer {
  static instances: MockYouTubePlayer[] = [];
  mute = vi.fn();
  unMute = vi.fn();
  playVideo = vi.fn();
  pauseVideo = vi.fn();
  seekTo = vi.fn();
  currentState = -1;
  getPlayerState = vi.fn(() => this.currentState);
  getCurrentTime = vi.fn(() => 0);
  getVolume = vi.fn(() => 50);
  setVolume = vi.fn();
  isMuted = vi.fn(() => true);
  destroy = vi.fn(() => this.iframe.remove());

  constructor(
    readonly iframe: HTMLIFrameElement,
    readonly options: YouTubePlayerConstructorOptions,
  ) {
    MockYouTubePlayer.instances.push(this);
  }

  ready() {
    this.options.events?.onReady?.({ target: this as unknown as YouTubeIframePlayer });
  }

  state(data: number) {
    this.currentState = data;
    this.options.events?.onStateChange?.({ data, target: this as unknown as YouTubeIframePlayer });
  }
}

type PlayerProps = ComponentProps<typeof Player>;
const tile = (videoId: string, overrides: Partial<PlayerProps> = {}): PlayerProps => ({
  platform: 'youtube',
  videoId,
  channelHandle: null,
  autoPlay: true,
  muted: true,
  enableKeyboard: false,
  trackPlayback: false,
  ...overrides,
});

describe('YouTube live iframe recovery', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-05T12:00:00Z'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    MockYouTubePlayer.instances = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function render(tiles: PlayerProps[], stableSlots = false) {
    await act(async () => {
      root.render(
        <I18nProvider locale="zh-Hant">
          {tiles.map((props, index) => <Player key={stableSlots ? index : props.videoId} {...props} />)}
        </I18nProvider>,
      );
    });
  }

  function iframe(videoId: string) {
    const element = container.querySelector<HTMLIFrameElement>(`iframe[src*="/embed/${videoId}?"]`);
    if (!element) throw new Error(`Missing iframe for ${videoId}`);
    return element;
  }

  async function ready(videoId: string, state = 1) {
    const element = iframe(videoId);
    await act(async () => { element.dispatchEvent(new Event('load')); });
    const player = MockYouTubePlayer.instances.find((instance) => instance.iframe === element);
    if (!player) throw new Error(`Missing SDK wrapper for ${videoId}`);
    await act(async () => {
      player.currentState = state; // By default, media started before the SDK ready callback.
      player.ready();
    });
    return player;
  }

  async function snapshot(videoId: string, status = 'live') {
    await act(async () => window.dispatchEvent(new CustomEvent(STREAM_VIEWERS_EVENT, {
      detail: { platform: 'youtube', videoId, status, concurrentViewers: 10 },
    })));
  }

  // Match StreamLiveState's successful-poll order: VIEWERS first, then the
  // STATUS broadcast when the reported status changes.
  async function statusPoll(videoId: string, status: 'live' | 'scheduled' | 'ended') {
    await act(async () => {
      window.dispatchEvent(new CustomEvent(STREAM_VIEWERS_EVENT, {
        detail: { platform: 'youtube', videoId, status, concurrentViewers: 10 },
      }));
      window.dispatchEvent(new CustomEvent(STREAM_STATUS_EVENT, {
        detail: { platform: 'youtube', videoId, status },
      }));
    });
  }

  async function queueRecovery(stableSlots = false) {
    await render([tile('live')], stableSlots);
    const first = await ready('live');
    await act(async () => first.state(0));
    const pending = await ready('live');
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      pending.state(0);
    });
    return { first, pending, before: iframe('live') };
  }

  it('recovers a second ENDED at the cooldown deadline without another provider event', async () => {
    const { pending, before } = await queueRecovery();
    await act(async () => vi.advanceTimersByTime(28_999));
    expect(iframe('live')).toBe(before);
    await act(async () => vi.advanceTimersByTime(1));
    expect(iframe('live')).not.toBe(before);
    expect(pending.destroy).toHaveBeenCalledOnce();
  });

  async function queueRecoveryBeforeReady() {
    await render([tile('live', { trackPlayback: true, enableKeyboard: true })]);
    const first = await ready('live');
    await act(async () => first.state(0));
    const before = iframe('live');
    await act(async () => before.dispatchEvent(new Event('load')));
    const pending = MockYouTubePlayer.instances.find(player => player.iframe === before)!;
    await act(async () => { vi.advanceTimersByTime(1_000); pending.state(0); });
    return { pending, before };
  }

  function observeRecoverySuperseded(player: MockYouTubePlayer, observation: string) {
    if (observation === 'playing-event') player.state(1);
    else if (observation === 'buffering-event') player.state(3);
    else {
      player.currentState = observation.endsWith('buffering') ? 3 : 1;
      if (observation === 'chapter-playing') {
        window.dispatchEvent(new CustomEvent('tsubaki:seek', { detail: { seconds: 125 } }));
      } else if (observation.startsWith('snapshot-')) {
        window.dispatchEvent(new CustomEvent(STREAM_VIEWERS_EVENT, {
          detail: { platform: 'youtube', videoId: 'live', status: 'live', concurrentViewers: 10 },
        }));
      } else player.ready();
    }
  }

  it.each(['ready-playing', 'ready-buffering', 'chapter-playing', 'playing-event', 'buffering-event', 'snapshot-playing', 'snapshot-buffering'])('retires queued ENDED after %s without replenishing the normal allowance', async observation => {
    const { pending, before } = await queueRecoveryBeforeReady();
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      observeRecoverySuperseded(pending, observation);
      pending.currentState = 0; // No fresh ENDED callback after the observation.
      vi.advanceTimersByTime(28_000);
    });
    expect(iframe('live')).toBe(before);
    expect(pending.destroy).not.toHaveBeenCalled();
    await act(async () => pending.state(0)); // A fresh ENDED still gets normal attempt two.
    expect(iframe('live')).not.toBe(before);
    const third = await ready('live');
    await act(async () => { third.state(0); vi.advanceTimersByTime(30_000); });
    const finalPlayer = await ready('live');
    const finalFrame = iframe('live');
    await act(async () => { finalPlayer.state(0); vi.advanceTimersByTime(60_000); });
    expect(iframe('live')).toBe(finalFrame);
    expect(MockYouTubePlayer.instances).toHaveLength(4); // Initial iframe plus exactly three attempts.
  });

  it.each(['ready-playing', 'ready-buffering', 'chapter-playing', 'snapshot-playing', 'snapshot-buffering'])('keeps the original cooldown for fresh ENDED after %s cancels the old request', async observation => {
    const { pending, before } = await queueRecoveryBeforeReady();
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      observeRecoverySuperseded(pending, observation);
      vi.advanceTimersByTime(3_000);
      pending.state(0); // Fresh request at T+5, still due at T+30.
      vi.advanceTimersByTime(24_999);
    });
    expect(iframe('live')).toBe(before);
    await act(async () => vi.advanceTimersByTime(1));
    expect(iframe('live')).not.toBe(before);
    expect(pending.destroy).toHaveBeenCalledOnce();
  });

  it.each(['ready-playing', 'ready-buffering', 'chapter-playing'])('retires hidden queued ENDED after %s before visibility returns', async observation => {
    const { pending, before } = await queueRecoveryBeforeReady();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(1_000);
        observeRecoverySuperseded(pending, observation);
        pending.currentState = 0; // Getter-only change cannot revive the invalidated request.
        vi.advanceTimersByTime(60_000);
      });
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(iframe('live')).toBe(before);
      await act(async () => pending.state(0));
      expect(iframe('live')).not.toBe(before); // A new visible ENDED still recovers.
    } finally { vi.restoreAllMocks(); }
  });

  it.each(['ready', 'snapshot'])('retires queued ENDED when %s accepts pause, before a newer asynchronous resume', async observation => {
    const { pending, before } = await queueRecoveryBeforeReady();
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      pending.currentState = 2;
      // No outstanding SDK command: this pause is authoritative.
      if (observation === 'ready') pending.ready();
      else window.dispatchEvent(new CustomEvent(STREAM_VIEWERS_EVENT, {
        detail: { platform: 'youtube', videoId: 'live', status: 'live', concurrentViewers: 10 },
      }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
      pending.currentState = 0; // No fresh ENDED callback after the new resume command.
      vi.advanceTimersByTime(28_000);
    });
    expect(pending.playVideo).toHaveBeenCalledOnce();
    expect(iframe('live')).toBe(before);
    await act(async () => pending.state(0));
    expect(iframe('live')).not.toBe(before);
  });

  it.each(['ready', 'snapshot'])('does not discard a fresh ENDED request from an unconfirmed resume after stale %s PAUSED', async observation => {
    const { pending, before } = await queueRecoveryBeforeReady();
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      pending.currentState = 2;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
      pending.state(0); // A fresh ENDED after the explicit resume may recover.
      pending.currentState = 2; // Getter still reflects the older PAUSED SDK state.
      if (observation === 'ready') pending.ready();
      else window.dispatchEvent(new CustomEvent(STREAM_VIEWERS_EVENT, {
        detail: { platform: 'youtube', videoId: 'live', status: 'live', concurrentViewers: 10 },
      }));
      pending.currentState = 0;
      vi.advanceTimersByTime(27_999);
    });
    expect(iframe('live')).toBe(before);
    await act(async () => vi.advanceTimersByTime(1));
    expect(iframe('live')).not.toBe(before);
  });

  it('coalesces repeated ENDED events without postponing the deadline or exceeding three attempts', async () => {
    const { pending, before } = await queueRecovery();
    for (let index = 0; index < 3; index += 1) {
      await act(async () => {
        vi.advanceTimersByTime(5_000);
        pending.state(0);
      });
    }
    await act(async () => vi.advanceTimersByTime(14_000));
    expect(iframe('live')).not.toBe(before);
    const third = await ready('live');
    await act(async () => third.state(0));
    await act(async () => vi.advanceTimersByTime(30_000));
    const finalPlayer = await ready('live');
    const finalFrame = iframe('live');
    await act(async () => {
      finalPlayer.state(0);
      vi.advanceTimersByTime(120_000);
      finalPlayer.state(1);
      finalPlayer.state(0);
    });
    expect(iframe('live')).toBe(finalFrame);
    expect(MockYouTubePlayer.instances).toHaveLength(4);
    expect(finalPlayer.destroy).not.toHaveBeenCalled();
  });

  it.each([false, true])('respects a deliberate pause before spurious ENDED, including buffering=%s', async buffering => {
    await render([tile('live')]);
    const player = await ready('live');
    const before = iframe('live');
    await act(async () => {
      player.state(2);
      if (buffering) player.state(3);
      player.state(0);
      vi.advanceTimersByTime(60_000);
    });
    expect(iframe('live')).toBe(before);
    expect(player.playVideo).not.toHaveBeenCalled();
    await act(async () => {
      player.state(1); // A real user resume establishes new intent.
      player.state(0);
    });
    expect(iframe('live')).not.toBe(before);
  });

  it.each(['pause', 'playing', 'ended-status', 'ended-snapshot', 'ended-prop', 'scheduled-status', 'scheduled-snapshot', 'scheduled-prop', 'autoplay-blocked'])('cancels queued recovery after %s', async reason => {
    const { pending, before } = await queueRecovery();
    await act(async () => {
      if (reason === 'pause') { pending.state(2); pending.state(0); }
      if (reason === 'playing') {
        pending.state(1);
        pending.currentState = 0; // No new ENDED callback: the old request must be gone.
      }
      if (reason === 'ended-status' || reason === 'scheduled-status') {
        window.dispatchEvent(new CustomEvent(STREAM_STATUS_EVENT, {
          detail: { platform: 'youtube', videoId: 'live', status: reason === 'ended-status' ? 'ended' : 'scheduled' },
        }));
      }
      if (reason === 'autoplay-blocked') pending.options.events?.onAutoplayBlocked?.({ target: pending as unknown as YouTubeIframePlayer });
    });
    if (reason === 'ended-snapshot' || reason === 'scheduled-snapshot') {
      await snapshot('live', reason === 'ended-snapshot' ? 'ended' : 'scheduled');
      await act(async () => pending.state(0)); // A late provider event cannot revive non-live recovery.
    }
    if (reason === 'ended-prop') await render([tile('live', { isEnded: true })]);
    if (reason === 'scheduled-prop') await render([tile('live', { status: 'scheduled' })]);
    await act(async () => vi.advanceTimersByTime(90_000));
    expect(iframe('live')).toBe(before);
    expect(pending.playVideo).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps actual playback intent when an autoplay request clears, paused=%s', async paused => {
    await render([tile('live')]);
    const player = await ready('live');
    await act(async () => player.state(paused ? 2 : 1));
    await render([tile('live', { autoPlay: false })]);
    const before = iframe('live');
    await act(async () => player.state(0));
    if (paused) expect(iframe('live')).toBe(before);
    else expect(iframe('live')).not.toBe(before);
  });

  it('does not start an idle primary on ENDED before playback is requested', async () => {
    await render([tile('idle', { autoPlay: false })]);
    const element = iframe('idle');
    await act(async () => element.dispatchEvent(new Event('load')));
    const player = MockYouTubePlayer.instances[0]!;
    await act(async () => { player.ready(); player.state(0); });
    expect(iframe('idle')).toBe(element);
    expect(player.playVideo).not.toHaveBeenCalled();
  });

  it.each([
    { autoPlay: true, readyState: -1, bufferingEvent: false },
    { autoPlay: true, readyState: 3, bufferingEvent: false },
    { autoPlay: false, readyState: 3, bufferingEvent: false },
    { autoPlay: false, readyState: -1, bufferingEvent: true },
  ])('allows requested or buffering playback without requiring a PLAYING callback: %j', async ({ autoPlay, readyState, bufferingEvent }) => {
    await render([tile('live', { autoPlay })]);
    const player = await ready('live', readyState);
    const before = iframe('live');
    await act(async () => {
      if (bufferingEvent) player.state(3);
      player.state(0);
    });
    expect(iframe('live')).not.toBe(before);
  });

  it.each([1, 2, 3, -1])('does not rebuild if the SDK now reports state %s without a callback', async state => {
    const { pending, before } = await queueRecovery();
    pending.currentState = state;
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(iframe('live')).toBe(before);
  });

  it('defers hidden playback until visibility returns, within the same recovery allowance', async () => {
    const { pending, before } = await queueRecovery();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(60_000);
      });
      expect(iframe('live')).toBe(before);
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(iframe('live')).not.toBe(before);
      expect(pending.destroy).toHaveBeenCalledOnce();
    } finally { visibility.mockRestore(); }
  });

  it('does not resume a deferred hidden player after the viewer pauses it', async () => {
    const { pending, before } = await queueRecovery();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        pending.state(2);
        pending.state(0);
        vi.advanceTimersByTime(60_000);
      });
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(iframe('live')).toBe(before);
    } finally { visibility.mockRestore(); }
  });

  it('ignores callbacks from the destroyed player without canceling current queued work', async () => {
    const { first, before } = await queueRecovery();
    await act(async () => {
      first.state(2);
      first.state(1);
      first.state(0);
      vi.advanceTimersByTime(29_000);
    });
    expect(iframe('live')).not.toBe(before);
    const current = await ready('live');
    const currentFrame = iframe('live');
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      first.state(0);
      vi.advanceTimersByTime(30_000);
    });
    expect(iframe('live')).toBe(currentFrame);
    expect(current.destroy).not.toHaveBeenCalled();
  });

  it.each(['unmount', 'feed-change'])('discards queued recovery on %s', async reason => {
    const { pending } = await queueRecovery(true);
    await render(reason === 'unmount' ? [] : [tile('next')], true);
    const nextFrame = reason === 'feed-change' ? iframe('next') : null;
    const nextPlayer = reason === 'feed-change' ? await ready('next') : null;
    await act(async () => {
      pending.state(0);
      vi.advanceTimersByTime(60_000);
    });
    expect(pending.destroy).toHaveBeenCalledOnce();
    if (nextFrame) {
      expect(iframe('next')).toBe(nextFrame);
      expect(nextPlayer?.destroy).not.toHaveBeenCalled();
    } else expect(container.querySelector('iframe')).toBeNull();
  });

  it.each(['scheduled', 'ended'] as const)('accepts an explicit %s-to-live prop correction without a status event', async status => {
    await render([tile('live')]);
    const player = await ready('live');
    await render([tile('live', { status })]);
    const before = iframe('live');
    await render([tile('live', { status: 'live' })]);
    await act(async () => player.state(0));
    expect(iframe('live')).not.toBe(before);
  });

  it('keeps an explicit archive guard when only its status prop changes to live', async () => {
    await render([tile('archive', { status: 'ended', isEnded: true })]);
    const player = await ready('archive');
    const before = iframe('archive');
    await render([tile('archive', { status: 'live', isEnded: true })]);
    await act(async () => player.state(0));
    expect(iframe('archive')).toBe(before);
  });

  it('retains an ended snapshot through unrelated live-prop renders', async () => {
    await render([tile('live')]);
    const player = await ready('live');
    const before = iframe('live');
    await snapshot('live', 'ended');
    await render([tile('live', { muted: false, enableKeyboard: true, isEnded: false })]);
    await act(async () => player.state(0));
    expect(iframe('live')).toBe(before);
  });

  it.each(['ended-snapshot', 'scheduled-snapshot', 'paused', 'autoplay-blocked'])('does not carry %s into a new video in the same mounted slot', async reason => {
    await render([tile('old')], true);
    const oldPlayer = await ready('old');
    if (reason === 'ended-snapshot' || reason === 'scheduled-snapshot') {
      await snapshot('old', reason === 'ended-snapshot' ? 'ended' : 'scheduled');
    }
    await act(async () => {
      if (reason === 'paused') oldPlayer.state(2);
      if (reason === 'autoplay-blocked') oldPlayer.options.events?.onAutoplayBlocked?.({ target: oldPlayer as unknown as YouTubeIframePlayer });
    });
    await render([tile('next')], true);
    const current = await ready('next', -1);
    const before = iframe('next');
    await act(async () => current.state(0));
    expect(iframe('next')).not.toBe(before);
    expect(oldPlayer.destroy).toHaveBeenCalledOnce();
  });

  it.each([false, true])('keeps snapshot go-live authoritative through an autoplay-only render, queued=%s', async queued => {
    await render([tile('waiting', { status: 'scheduled' })]);
    await ready('waiting', 5);
    await statusPoll('waiting', 'live');
    let player = await ready('waiting');
    if (queued) {
      await act(async () => player.state(0));
      player = await ready('waiting');
      await act(async () => { vi.advanceTimersByTime(1_000); player.state(0); });
    }
    const before = iframe('waiting');
    await render([tile('waiting', { status: 'scheduled', autoPlay: false })]);
    if (!queued) await act(async () => player.state(0));
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(iframe('waiting')).not.toBe(before);
    expect(player.destroy).toHaveBeenCalledOnce();
  });

  it.each(['paused', 'paused-buffering', 'playing', 'buffering', 'hidden', 'archive'])('does not restart %s playback on ordered scheduled-to-live snapshots', async reason => {
    await render([tile('live', { isEnded: reason === 'archive' })]);
    const player = await ready('live');
    await act(async () => {
      if (reason === 'paused' || reason === 'paused-buffering') player.state(2);
      if (reason === 'buffering' || reason === 'paused-buffering') player.state(3);
      if (reason === 'hidden' || reason === 'archive') player.currentState = 5;
    });
    if (reason === 'hidden') vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const before = iframe('live');
    try {
      await statusPoll('live', 'scheduled');
      await statusPoll('live', 'live');
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(iframe('live')).toBe(before);
      expect(player.playVideo).not.toHaveBeenCalled();
      expect(player.destroy).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });

  it('embeds from www.youtube.com, on first render and when the iframe is rebuilt', async () => {
    // The nocookie host never receives the viewer's youtube.com cookies, which
    // YouTube's "Sign in to confirm you're not a bot" gate looks for.
    await render([tile('host', { status: 'scheduled', autoPlay: false })]);
    const first = new URL(iframe('host').src);
    expect(first.origin).toBe('https://www.youtube.com');
    expect(first.pathname).toBe('/embed/host');
    expect(first.searchParams.get('enablejsapi')).toBe('1');
    expect(first.searchParams.get('origin')).toBe(window.location.origin);
    const before = iframe('host');
    await ready('host', 5);
    await statusPoll('host', 'live');
    expect(iframe('host')).not.toBe(before);
    const rebuilt = new URL(iframe('host').src);
    expect(rebuilt.origin).toBe('https://www.youtube.com');
    expect(rebuilt.searchParams.get('origin')).toBe(window.location.origin);
  });

  it('preserves automatic go-live handover for an initially idle scheduled waiting room', async () => {
    await render([tile('waiting', { status: 'scheduled', autoPlay: false })]);
    const player = await ready('waiting', 5);
    const before = iframe('waiting');
    await statusPoll('waiting', 'live');
    expect(iframe('waiting')).not.toBe(before);
    expect(player.destroy).toHaveBeenCalledOnce();
    expect(new URL(iframe('waiting').src).searchParams.get('autoplay')).toBe('1');
  });

  it('does not turn an initially live idle tile into autoplay on a scheduled status correction', async () => {
    await render([tile('idle', { autoPlay: false })]);
    const player = await ready('idle', 5);
    const before = iframe('idle');
    await statusPoll('idle', 'scheduled');
    await statusPoll('idle', 'live');
    expect(iframe('idle')).toBe(before);
    expect(player.playVideo).not.toHaveBeenCalled();
  });

  it('allows automatic handover when the mounted slot receives a new scheduled video', async () => {
    await render([tile('old', { autoPlay: false })], true);
    const old = await ready('old', 5);
    await render([tile('waiting', { autoPlay: false, status: 'scheduled' })], true);
    const player = await ready('waiting', 5);
    const before = iframe('waiting');
    await statusPoll('waiting', 'live');
    expect(iframe('waiting')).not.toBe(before);
    expect(old.destroy).toHaveBeenCalledOnce();
    expect(player.destroy).toHaveBeenCalledOnce();
  });

  it('does not grant idle autoplay when the same video prop is corrected to scheduled', async () => {
    await render([tile('idle', { autoPlay: false })]);
    const player = await ready('idle', 5);
    await render([tile('idle', { autoPlay: false, status: 'scheduled' })]);
    const before = iframe('idle');
    await statusPoll('idle', 'live');
    expect(iframe('idle')).toBe(before);
    expect(player.playVideo).not.toHaveBeenCalled();
    expect(player.destroy).not.toHaveBeenCalled();
  });

  it('cannot replenish a consumed source handover with same-video status prop flaps', async () => {
    const props = { autoPlay: false, status: 'scheduled' as const };
    await render([tile('waiting', props)]);
    await ready('waiting', 5);
    await statusPoll('waiting', 'live');
    const live = await ready('waiting');
    await act(async () => live.state(0)); // Normal recovery starts the 30-second clock.
    const current = await ready('waiting', 0);
    const before = iframe('waiting');
    await act(async () => vi.advanceTimersByTime(5_000));
    await render([tile('waiting', { ...props, status: 'live' })]);
    await render([tile('waiting', props)]);
    await statusPoll('waiting', 'live');
    expect(iframe('waiting')).toBe(before);
    await act(async () => vi.advanceTimersByTime(24_999));
    expect(iframe('waiting')).toBe(before);
    await act(async () => vi.advanceTimersByTime(1));
    expect(iframe('waiting')).not.toBe(before);
    expect(current.destroy).toHaveBeenCalledOnce();
  });

  it.each([0, 5])('keeps an owed hidden idle handover when same-video props catch up to live, state=%s', async state => {
    await render([tile('waiting', { autoPlay: false, status: 'scheduled' })]);
    const player = await ready('waiting', state);
    const before = iframe('waiting');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await statusPoll('waiting', 'live');
      await render([tile('waiting', { autoPlay: false, status: 'live' })]);
      expect(iframe('waiting')).toBe(before);
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(iframe('waiting')).not.toBe(before);
      expect(player.destroy).toHaveBeenCalledOnce();
      const stable = iframe('waiting');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(iframe('waiting')).toBe(stable);
    } finally { vi.restoreAllMocks(); }
  });

  it.each([-1, 5, 2])('records automatic handover intent without masking replacement READY pause, state=%s', async state => {
    await render([tile('waiting', { autoPlay: false, status: 'scheduled' })]);
    await ready('waiting', 5);
    await statusPoll('waiting', 'live');
    const replacement = await ready('waiting', state);
    const before = iframe('waiting');
    expect(replacement.playVideo).not.toHaveBeenCalled();
    await act(async () => {
      if (state === 2) replacement.state(3); // Unsolicited buffering cannot undo pause.
      replacement.state(0);
    });
    if (state === 2) expect(iframe('waiting')).toBe(before);
    else expect(iframe('waiting')).not.toBe(before);
  });

  it.each(['ready', 'playing-event', 'chapter-request'])('retires the source waiting-room permission after actual %s proof without a pending handover', async proof => {
    await render([tile('waiting', { status: 'scheduled', trackPlayback: true })]);
    const player = await ready('waiting', 5);
    await render([tile('waiting', { status: 'live', trackPlayback: true })]);
    await act(async () => {
      if (proof === 'ready') { player.currentState = 1; player.ready(); }
      else if (proof === 'chapter-request') {
        player.currentState = 1;
        window.dispatchEvent(new CustomEvent('tsubaki:seek', { detail: { seconds: 125 } }));
      } else player.state(1);
      player.currentState = 5;
    });
    const before = iframe('waiting');
    await statusPoll('waiting', 'scheduled');
    await statusPoll('waiting', 'live');
    expect(iframe('waiting')).toBe(before);
    expect(player.destroy).not.toHaveBeenCalled();
  });

  it.each(['playing-event', 'ready', 'false-ended', 'two-snapshot'])('keeps normal recovery spacing after %s supersedes the original waiting room', async prior => {
    await render([tile('waiting', { status: 'scheduled' })]);
    let player = await ready('waiting', 5);
    await render([tile('waiting', { status: 'live' })]);
    if (prior === 'playing-event' || prior === 'ready') {
      await act(async () => {
        if (prior === 'ready') { player.currentState = 1; player.ready(); }
        else player.state(1);
      });
    }
    if (prior === 'two-snapshot') {
      await snapshot('waiting');
      await act(async () => vi.advanceTimersByTime(15_000));
      await snapshot('waiting');
      player = await ready('waiting', -1); // No actual PLAYING proof from either generation.
    }
    await act(async () => player.state(0)); // Normal attempt at T starts the cooldown.
    const current = await ready('waiting', 0);
    await act(async () => current.state(0));
    const before = iframe('waiting');
    await act(async () => vi.advanceTimersByTime(5_000));
    await statusPoll('waiting', 'scheduled');
    await act(async () => vi.advanceTimersByTime(15_000));
    await statusPoll('waiting', 'live');
    expect(iframe('waiting')).toBe(before);
    await act(async () => vi.advanceTimersByTime(9_999));
    expect(iframe('waiting')).toBe(before);
    await act(async () => vi.advanceTimersByTime(1));
    expect(iframe('waiting')).not.toBe(before);
    expect(current.destroy).toHaveBeenCalledOnce();
  });

  it.each([false, true])('reconciles actual PLAYING observed during an idle handover without READY, blocked=%s', async blocked => {
    await render([tile('waiting', { autoPlay: false, status: 'scheduled' })]);
    const before = iframe('waiting');
    await act(async () => before.dispatchEvent(new Event('load')));
    const player = MockYouTubePlayer.instances[0]!;
    player.currentState = 5;
    if (blocked) await act(async () => player.options.events?.onAutoplayBlocked?.({ target: player as unknown as YouTubeIframePlayer }));
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await statusPoll('waiting', 'live');
      player.currentState = 1; // Actual SDK proof, without READY or a PLAYING callback.
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(iframe('waiting')).toBe(before);
      expect(player.playVideo).not.toHaveBeenCalled();
      await act(async () => player.state(0));
      expect(iframe('waiting')).not.toBe(before);
      expect(player.destroy).toHaveBeenCalledOnce();
    } finally { vi.restoreAllMocks(); }
  });

  it.each([false, true])('records initial BUFFERING intent at handover without clearing an autoplay block, blocked=%s', async blocked => {
    await render([tile('waiting', { autoPlay: false, status: 'scheduled' })]);
    const before = iframe('waiting');
    await act(async () => before.dispatchEvent(new Event('load')));
    const player = MockYouTubePlayer.instances[0]!;
    player.currentState = 5;
    if (blocked) await act(async () => player.options.events?.onAutoplayBlocked?.({ target: player as unknown as YouTubeIframePlayer }));
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await statusPoll('waiting', 'live');
      player.currentState = 3; // Requested playback, weaker than actual PLAYING proof.
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(iframe('waiting')).toBe(before);
      expect(player.playVideo).not.toHaveBeenCalled();
      await act(async () => player.state(0));
      if (blocked) expect(iframe('waiting')).toBe(before);
      else expect(iframe('waiting')).not.toBe(before);
    } finally { vi.restoreAllMocks(); }
  });

  it.each([2, 3])('does not resume a deliberate pause from handover-time SDK state %s without READY', async state => {
    await render([tile('waiting', { autoPlay: false, status: 'scheduled' })]);
    const before = iframe('waiting');
    await act(async () => before.dispatchEvent(new Event('load')));
    const player = MockYouTubePlayer.instances[0]!;
    player.currentState = 5;
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await statusPoll('waiting', 'live');
      await act(async () => player.state(2));
      player.currentState = state;
      visibility.mockReturnValue('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        player.state(3);
        player.state(0);
        vi.advanceTimersByTime(60_000);
      });
      expect(iframe('waiting')).toBe(before);
      expect(player.playVideo).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });

  it.each(['before-wrapper', 'hidden'].flatMap(deferral =>
    ['chapter', 'autoplay', 'ready', 'playing-event'].map(observation => ({ deferral, observation })),
  ))('actual PLAYING retires an owed handover without spending normal attempts: %j', async ({ deferral, observation }) => {
    const props = { autoPlay: false, status: 'scheduled' as const, trackPlayback: true };
    await render([tile('waiting', props)]);
    const before = iframe('waiting');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      if (deferral === 'before-wrapper') await statusPoll('waiting', 'live');
      await act(async () => before.dispatchEvent(new Event('load')));
      const player = MockYouTubePlayer.instances.find(instance => instance.iframe === before)!;
      player.currentState = 5;
      if (deferral === 'hidden') {
        visibility.mockReturnValue('hidden');
        await statusPoll('waiting', 'live');
      }
      player.currentState = 1; // Actual playback, but no READY/state callback unless this is a control.
      if (observation === 'autoplay') await render([tile('waiting', { ...props, autoPlay: true })]);
      else await act(async () => {
        if (observation === 'chapter') window.dispatchEvent(new CustomEvent('tsubaki:seek', { detail: { seconds: 125 } }));
        else if (observation === 'ready') player.ready();
        else player.state(1);
      });
      expect(iframe('waiting')).toBe(before);
      expect(player.playVideo).toHaveBeenCalledTimes(observation === 'chapter' || observation === 'autoplay' ? 1 : 0);
      player.currentState = 0; // No fresh ENDED event: old handover cannot create a recovery.
      visibility.mockReturnValue('hidden');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(iframe('waiting')).toBe(before);
      expect(player.destroy).not.toHaveBeenCalled();
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(iframe('waiting')).toBe(before);

      await act(async () => player.state(0)); // Fresh ENDED starts normal attempt one.
      expect(iframe('waiting')).not.toBe(before);
      const second = await ready('waiting');
      const secondFrame = iframe('waiting');
      await act(async () => { second.state(0); vi.advanceTimersByTime(29_999); });
      expect(iframe('waiting')).toBe(secondFrame);
      await act(async () => vi.advanceTimersByTime(1));
      const third = await ready('waiting');
      await act(async () => { third.state(0); vi.advanceTimersByTime(30_000); });
      const finalPlayer = await ready('waiting');
      const finalFrame = iframe('waiting');
      await act(async () => { finalPlayer.state(0); vi.advanceTimersByTime(60_000); });
      expect(iframe('waiting')).toBe(finalFrame);
      expect(MockYouTubePlayer.instances).toHaveLength(4);
    } finally { vi.restoreAllMocks(); }
  });

  it.each(['before-wrapper', 'hidden'].flatMap(deferral =>
    ['chapter', 'autoplay'].flatMap(request => [-1, 5].map(state => ({ deferral, request, state }))),
  ))('retains the owed handover when a command has no PLAYING proof: %j', async ({ deferral, request, state }) => {
    const props = { autoPlay: false, status: 'scheduled' as const, trackPlayback: true };
    await render([tile('waiting', props)]);
    const before = iframe('waiting');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      if (deferral === 'before-wrapper') await statusPoll('waiting', 'live');
      await act(async () => before.dispatchEvent(new Event('load')));
      const player = MockYouTubePlayer.instances.find(instance => instance.iframe === before)!;
      player.currentState = state;
      if (deferral === 'hidden') {
        visibility.mockReturnValue('hidden');
        await statusPoll('waiting', 'live');
      }
      if (request === 'autoplay') await render([tile('waiting', { ...props, autoPlay: true })]);
      else await act(async () => window.dispatchEvent(new CustomEvent('tsubaki:seek', { detail: { seconds: 125 } })));
      expect(player.playVideo).toHaveBeenCalledOnce();
      expect(iframe('waiting')).toBe(before);
      visibility.mockReturnValue('hidden');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(iframe('waiting')).not.toBe(before);
      expect(player.destroy).toHaveBeenCalledOnce();
    } finally { vi.restoreAllMocks(); }
  });

  it.each([0, 5])('retains one hidden blocked waiting-room handover until visible, state=%s', async state => {
    await render([tile('waiting', { status: 'scheduled', autoPlay: false })]);
    const player = await ready('waiting', state);
    player.getVolume.mockReturnValue(37);
    await act(async () => player.options.events?.onAutoplayBlocked?.({ target: player as unknown as YouTubeIframePlayer }));
    const before = iframe('waiting');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await statusPoll('waiting', 'live');
      expect(iframe('waiting')).toBe(before);
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(iframe('waiting')).not.toBe(before);
      const replacement = await ready('waiting');
      expect(replacement.setVolume).toHaveBeenCalledWith(37);
      expect(replacement.mute).toHaveBeenCalled();
      const stable = iframe('waiting');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await statusPoll('waiting', 'live');
      expect(iframe('waiting')).toBe(stable);
    } finally { vi.restoreAllMocks(); }
  });

  it.each([0, 5])('retains a go-live handover received before SDK READY, state=%s', async state => {
    await render([tile('waiting', { status: 'scheduled', autoPlay: false })]);
    const before = iframe('waiting');
    await statusPoll('waiting', 'live');
    expect(iframe('waiting')).toBe(before);
    const player = await ready('waiting', state);
    expect(iframe('waiting')).not.toBe(before);
    expect(player.destroy).toHaveBeenCalledOnce();
  });

  it.each([0, 5])('fulfils a pending handover from a valid SDK state without any READY callback, state=%s', async state => {
    await render([tile('waiting', { status: 'scheduled', autoPlay: false })]);
    const before = iframe('waiting');
    await statusPoll('waiting', 'live');
    await act(async () => before.dispatchEvent(new Event('load')));
    const player = MockYouTubePlayer.instances[0]!;
    await act(async () => player.state(state));
    expect(iframe('waiting')).not.toBe(before);
    expect(player.destroy).toHaveBeenCalledOnce();
    const replacement = iframe('waiting');
    await act(async () => { player.state(state); document.dispatchEvent(new Event('visibilitychange')); });
    expect(iframe('waiting')).toBe(replacement);
  });

  it('does not let an old SDK state fulfil a new source handover', async () => {
    await render([tile('old', { status: 'scheduled', autoPlay: false })], true);
    const old = await ready('old', 5);
    await render([tile('next', { status: 'scheduled', autoPlay: false })], true);
    const before = iframe('next');
    await statusPoll('next', 'live');
    await act(async () => old.state(5));
    expect(iframe('next')).toBe(before);
    const current = await ready('next', 5);
    expect(iframe('next')).not.toBe(before);
    expect(current.destroy).toHaveBeenCalledOnce();
  });

  it('coalesces a deferred handover with hidden ENDED and repeated visibility without replacement READY', async () => {
    await render([tile('waiting', { status: 'scheduled' })]);
    const player = await ready('waiting', 5);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await statusPoll('waiting', 'live');
      await act(async () => player.state(0));
      const before = iframe('waiting');
      visibility.mockReturnValue('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        document.dispatchEvent(new Event('visibilitychange'));
        player.state(0);
      });
      expect(iframe('waiting')).not.toBe(before);
      const replacement = iframe('waiting');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        player.state(0);
        vi.advanceTimersByTime(60_000);
      });
      expect(iframe('waiting')).toBe(replacement);
      expect(player.destroy).toHaveBeenCalledOnce();
    } finally { vi.restoreAllMocks(); }
  });

  it.each(['pause', 'ended', 'scheduled', 'source-change'])('cancels a hidden go-live handover after %s', async reason => {
    await render([tile('waiting', { status: 'scheduled' })], true);
    const player = await ready('waiting', 5);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await statusPoll('waiting', 'live');
      if (reason === 'pause') await act(async () => { player.state(2); player.currentState = 0; });
      if (reason === 'ended' || reason === 'scheduled') await statusPoll('waiting', reason);
      if (reason === 'source-change') {
        await render([tile('next')], true);
        await ready('next', 5);
      }
      const currentId = reason === 'source-change' ? 'next' : 'waiting';
      const before = iframe(currentId);
      visibility.mockReturnValue('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(60_000);
      });
      expect(iframe(currentId)).toBe(before);
    } finally { vi.restoreAllMocks(); }
  });

  it.each([1, 3])('cancels a hidden handover when the current player becomes healthy, state=%s', async state => {
    await render([tile('waiting', { status: 'scheduled' })]);
    const player = await ready('waiting', 5);
    const before = iframe('waiting');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await statusPoll('waiting', 'live');
      await act(async () => {
        player.state(state);
        player.currentState = 0; // No new ENDED request: discard the old handover.
      });
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(iframe('waiting')).toBe(before);
    } finally { vi.restoreAllMocks(); }
  });

  it.each([1, 3])('cancels a hidden handover when READY already observes healthy playback, state=%s', async state => {
    await render([tile('waiting', { status: 'scheduled' })]);
    const before = iframe('waiting');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await statusPoll('waiting', 'live');
      const player = await ready('waiting', state);
      player.currentState = 0; // No state callback or new recovery request.
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(iframe('waiting')).toBe(before);
    } finally { vi.restoreAllMocks(); }
  });

  it.each(['k', ' '])('records explicit keyboard resume %j before a buffering-to-ended sequence', async key => {
    await render([tile('live', { enableKeyboard: true })]);
    const player = await ready('live');
    await act(async () => player.state(2));
    const before = iframe('live');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      player.state(3);
      player.state(0);
    });
    expect(player.playVideo).toHaveBeenCalledOnce();
    expect(iframe('live')).not.toBe(before);
  });

  it.each([false, true])('records a chapter seek play request before buffering-to-ended, parked=%s', async parked => {
    await render([tile('live', { trackPlayback: true })]);
    let player: MockYouTubePlayer;
    if (!parked) { player = await ready('live'); await act(async () => player.state(2)); }
    const before = iframe('live');
    await act(async () => window.dispatchEvent(new CustomEvent('tsubaki:seek', { detail: { seconds: 125 } })));
    if (parked) player = await ready('live', 2);
    await act(async () => { player.state(3); player.state(0); });
    expect(player!.seekTo).toHaveBeenCalledWith(125, true);
    expect(player!.playVideo).toHaveBeenCalledOnce();
    expect(iframe('live')).not.toBe(before);
  });

  it.each(['chapter', 'autoplay'])('preserves explicit %s intent when READY hands over a previously paused SDK', async request => {
    await render([tile('waiting', { status: 'scheduled', autoPlay: false, trackPlayback: true })]);
    await statusPoll('waiting', 'live');
    if (request === 'chapter') {
      await act(async () => window.dispatchEvent(new CustomEvent('tsubaki:seek', { detail: { seconds: 125 } })));
    } else {
      await render([tile('waiting', { status: 'scheduled', autoPlay: true, trackPlayback: true })]);
    }
    const before = iframe('waiting');
    const player = await ready('waiting', 2);
    expect(player.playVideo).toHaveBeenCalledOnce();
    expect(iframe('waiting')).toBe(before); // The command has not changed SDK state yet.
    await act(async () => { player.state(3); player.state(0); });
    expect(iframe('waiting')).not.toBe(before);
  });

  it.each(['keyboard', 'chapter', 'autoplay'])('lets a newer explicit %s request replace a deferred automatic handover', async request => {
    const props = { status: 'scheduled' as const, autoPlay: false, enableKeyboard: true, trackPlayback: true };
    await render([tile('waiting', props)]);
    const player = await ready('waiting', 5);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await statusPoll('waiting', 'live');
      player.currentState = 2; // SDK changed before its corresponding state callback.
      if (request === 'autoplay') await render([tile('waiting', { ...props, autoPlay: true })]);
      else await act(async () => {
        if (request === 'keyboard') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
        else window.dispatchEvent(new CustomEvent('tsubaki:seek', { detail: { seconds: 125 } }));
      });
      expect(player.playVideo).toHaveBeenCalledOnce();
      const before = iframe('waiting');
      visibility.mockReturnValue('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        player.state(3);
        player.state(0);
      });
      expect(iframe('waiting')).not.toBe(before);
    } finally { vi.restoreAllMocks(); }
  });

  it.each([
    { request: 'chapter', state: -1 }, { request: 'chapter', state: 5 },
    { request: 'autoplay', state: -1 }, { request: 'autoplay', state: 5 },
  ])('keeps a blocked go-live handover after a silent explicit play command: %j', async ({ request, state }) => {
    const props = { status: 'scheduled' as const, autoPlay: false, trackPlayback: true };
    await render([tile('waiting', props)]);
    const before = iframe('waiting');
    await statusPoll('waiting', 'live');
    if (request === 'chapter') {
      await act(async () => window.dispatchEvent(new CustomEvent('tsubaki:seek', { detail: { seconds: 125 } })));
    } else await render([tile('waiting', { ...props, autoPlay: true })]);
    await act(async () => before.dispatchEvent(new Event('load')));
    const player = MockYouTubePlayer.instances[0]!;
    await act(async () => {
      player.currentState = state;
      player.options.events?.onAutoplayBlocked?.({ target: player as unknown as YouTubeIframePlayer });
      player.ready(); // playVideo is a silent command; the SDK remains waiting.
    });
    expect(player.playVideo).toHaveBeenCalledOnce();
    expect(iframe('waiting')).not.toBe(before);
    expect(player.destroy).toHaveBeenCalledOnce();
  });

  it('preserves a newer K resume through a go-live status before the asynchronous play command settles', async () => {
    await render([tile('live', { enableKeyboard: true })]);
    const player = await ready('live');
    const before = iframe('live');
    await act(async () => {
      player.state(2);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    });
    await statusPoll('live', 'scheduled');
    await statusPoll('live', 'live');
    expect(iframe('live')).toBe(before); // The SDK still reports the old PAUSED state.
    await act(async () => { player.state(3); player.state(0); });
    expect(iframe('live')).not.toBe(before);
  });

  it('lets a real PAUSED callback override a newer explicit play request', async () => {
    await render([tile('live', { enableKeyboard: true })]);
    const player = await ready('live');
    const before = iframe('live');
    await act(async () => {
      player.state(2);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    });
    await statusPoll('live', 'scheduled');
    await statusPoll('live', 'live');
    await act(async () => { player.state(2); player.state(3); player.state(0); });
    expect(iframe('live')).toBe(before);
  });

  it('respects READY PAUSED when initial URL autoplay issued no new SDK play command', async () => {
    await render([tile('live')]);
    const player = await ready('live', 2);
    const before = iframe('live');
    expect(player.playVideo).not.toHaveBeenCalled();
    await act(async () => { player.state(3); player.state(0); });
    expect(iframe('live')).toBe(before);
  });

  it.each(['keyboard', 'native'])('does not replay a settled activation at late READY after %s pause', async pause => {
    const props = { autoPlay: false, enableKeyboard: true };
    await render([tile('live', props)]);
    const before = iframe('live');
    await act(async () => before.dispatchEvent(new Event('load')));
    const player = MockYouTubePlayer.instances[0]!;
    await render([tile('live', { ...props, autoPlay: true })]);
    expect(player.playVideo).toHaveBeenCalledOnce();
    await act(async () => {
      player.state(1);
      if (pause === 'keyboard') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
      player.state(2);
      player.ready();
    });
    expect(player.playVideo).toHaveBeenCalledOnce();
    await act(async () => { player.state(0); vi.advanceTimersByTime(60_000); });
    expect(iframe('live')).toBe(before);
    expect(player.destroy).not.toHaveBeenCalled();
  });

  it.each([-1, 5, 1, 3])('retries only unsettled activation at READY, state=%s', async state => {
    await render([tile('live', { autoPlay: false })]);
    const before = iframe('live');
    await act(async () => before.dispatchEvent(new Event('load')));
    const player = MockYouTubePlayer.instances[0]!;
    await render([tile('live', { autoPlay: true })]);
    expect(player.playVideo).toHaveBeenCalledOnce();
    await act(async () => { player.currentState = state; player.ready(); });
    expect(player.playVideo).toHaveBeenCalledTimes(state === -1 || state === 5 ? 2 : 1);
    expect(iframe('live')).toBe(before);
  });

  it.each(['keyboard', 'chapter'])('preserves a newer explicit %s resume through a stale late READY pause', async request => {
    const props = { autoPlay: false, enableKeyboard: true, trackPlayback: true };
    await render([tile('live', props)]);
    const before = iframe('live');
    await act(async () => before.dispatchEvent(new Event('load')));
    const player = MockYouTubePlayer.instances[0]!;
    await render([tile('live', { ...props, autoPlay: true })]);
    await act(async () => {
      player.state(1);
      player.state(2);
      if (request === 'keyboard') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
      else window.dispatchEvent(new CustomEvent('tsubaki:seek', { detail: { seconds: 125 } }));
      player.ready(); // Getter still reports the PAUSED state the new command is resuming.
      player.state(0);
    });
    expect(iframe('live')).not.toBe(before);
  });

  it('does not leave a redundant play command unconfirmed when the SDK already reports PLAYING', async () => {
    await render([tile('live', { autoPlay: false })]);
    const player = await ready('live');
    await render([tile('live', { autoPlay: true })]);
    expect(player.playVideo).toHaveBeenCalledOnce();
    player.currentState = 2;
    const before = iframe('live');
    await statusPoll('live', 'scheduled');
    await statusPoll('live', 'live');
    await act(async () => { player.state(3); player.state(0); });
    expect(iframe('live')).toBe(before);
  });

  it.each([false, true])('keeps live-source status corrections inside the existing rejoin cooldown, repeated=%s', async repeated => {
    await render([tile('live')]);
    const first = await ready('live');
    await act(async () => first.state(0));
    const current = await ready('live', 0);
    const before = iframe('live');
    await act(async () => vi.advanceTimersByTime(5_000));
    await statusPoll('live', 'scheduled');
    await statusPoll('live', 'live');
    expect(iframe('live')).toBe(before);
    if (repeated) {
      await act(async () => vi.advanceTimersByTime(5_000));
      await statusPoll('live', 'scheduled');
      await statusPoll('live', 'live');
      expect(iframe('live')).toBe(before);
    }
    await act(async () => vi.advanceTimersByTime((repeated ? 20_000 : 25_000) - 1));
    expect(iframe('live')).toBe(before);
    await act(async () => vi.advanceTimersByTime(1));
    expect(iframe('live')).not.toBe(before);
    expect(current.destroy).toHaveBeenCalledOnce();
  });

  it('does not reuse a consumed source waiting-room handover to bypass later recovery cooldown', async () => {
    await render([tile('waiting', { status: 'scheduled', autoPlay: false })]);
    await ready('waiting', 5);
    await statusPoll('waiting', 'live');
    const live = await ready('waiting');
    await act(async () => live.state(0));
    const current = await ready('waiting', 0);
    const before = iframe('waiting');
    await act(async () => vi.advanceTimersByTime(5_000));
    await statusPoll('waiting', 'scheduled');
    await statusPoll('waiting', 'live');
    expect(iframe('waiting')).toBe(before);
    await act(async () => vi.advanceTimersByTime(25_000));
    expect(iframe('waiting')).not.toBe(before);
    expect(current.destroy).toHaveBeenCalledOnce();
  });

  it.each([1, 3])('clears the previous iframe autoplay block only with READY playback proof, state=%s', async state => {
    await render([tile('waiting', { status: 'scheduled' })]);
    const old = await ready('waiting', 5);
    await act(async () => old.options.events?.onAutoplayBlocked?.({ target: old as unknown as YouTubeIframePlayer }));
    await statusPoll('waiting', 'live');
    expect(old.destroy).toHaveBeenCalledOnce();
    const replacement = await ready('waiting', state);
    const before = iframe('waiting');
    await act(async () => replacement.state(0));
    if (state === 1) expect(iframe('waiting')).not.toBe(before);
    else expect(iframe('waiting')).toBe(before);
  });

  it('rebuilds a scheduled waiting room once and preserves mute and volume', async () => {
    await render([tile('waiting', { status: 'scheduled' })]);
    const player = await ready('waiting', 5);
    player.getVolume.mockReturnValue(37);
    const before = iframe('waiting');
    await act(async () => {
      for (let i=0;i<2;i++) window.dispatchEvent(new CustomEvent(STREAM_STATUS_EVENT, {
        detail: {platform:'youtube',videoId:'waiting',status:'live'},
      }));
    });
    expect(iframe('waiting')).not.toBe(before);
    expect(player.destroy).toHaveBeenCalledOnce();
    const replacement = await ready('waiting');
    expect(replacement.setVolume).toHaveBeenCalledWith(37);expect(replacement.mute).toHaveBeenCalled();
    const stable=iframe('waiting');replacement.currentState = 5;
    await snapshot('waiting');await act(async()=>vi.advanceTimersByTime(15_000));await snapshot('waiting');
    expect(iframe('waiting')).toBe(stable);
  });

  it('recovers an initially live iframe still waiting after two normal snapshot polls only once', async () => {
    await render([tile('waiting', { status:'live' })]);
    const player=await ready('waiting');player.currentState = -1;
    const before=iframe('waiting');
    await snapshot('waiting');expect(iframe('waiting')).toBe(before);
    await act(async()=>vi.advanceTimersByTime(15_000));await snapshot('waiting');
    expect(iframe('waiting')).not.toBe(before);
    const replacement=await ready('waiting');replacement.currentState = -1;
    const stable=iframe('waiting');
    await act(async()=>vi.advanceTimersByTime(30_000));await snapshot('waiting');await snapshot('waiting');
    expect(iframe('waiting')).toBe(stable);
  });

  it.each([true, false])('preserves native mute=%s when it differs from the parent during recovery', async actualMute => {
    await render([tile('waiting', { status: 'live', muted: !actualMute })]);
    const player = await ready('waiting');
    player.currentState = 5;
    player.isMuted.mockReturnValue(actualMute);
    player.getVolume.mockReturnValue(23);
    await snapshot('waiting');
    await act(async () => vi.advanceTimersByTime(15_000));
    await snapshot('waiting');
    expect(new URL(iframe('waiting').src).searchParams.get('mute')).toBe(actualMute ? '1' : null);
    // An unrelated parent render must not overwrite the captured SDK value.
    await render([tile('waiting', { status: 'live', muted: !actualMute })]);
    const replacement = await ready('waiting');
    expect(actualMute ? replacement.mute : replacement.unMute).toHaveBeenCalled();
    expect(actualMute ? replacement.unMute : replacement.mute).not.toHaveBeenCalled();
    expect(replacement.setVolume).toHaveBeenCalledWith(23);
  });

  it('lets a newer parent mute change win while the replacement is loading', async () => {
    await render([tile('waiting', { status: 'live', muted: true })]);
    const player = await ready('waiting');
    player.currentState = 5;
    player.isMuted.mockReturnValue(true);
    await snapshot('waiting');
    await act(async () => vi.advanceTimersByTime(15_000));
    await snapshot('waiting');
    const replacementFrame = iframe('waiting');
    await render([tile('waiting', { status: 'live', muted: false })]);
    expect(iframe('waiting')).toBe(replacementFrame);
    const replacement = await ready('waiting');
    expect(replacement.unMute).toHaveBeenCalled();
    expect(replacement.mute).not.toHaveBeenCalled();
  });

  it.each(['paused','no-intent','autoplay-blocked','hidden'])('does not rebuild %s playback on a live snapshot',async reason=>{
    await render([tile('waiting',{status:'live',autoPlay:reason!=='no-intent'})]);
    const player=await ready('waiting', reason === 'no-intent' ? 5 : 1);player.currentState = reason==='paused'?2:5;
    if(reason==='autoplay-blocked') await act(async()=>player.options.events?.onAutoplayBlocked?.({target:player as unknown as YouTubeIframePlayer}));
    if(reason==='hidden') vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden');
    const before=iframe('waiting');await snapshot('waiting');await act(async()=>vi.advanceTimersByTime(15_000));await snapshot('waiting');
    expect(iframe('waiting')).toBe(before);
    vi.restoreAllMocks();
  });

  it('replaces only the ended multiview tile even when its autoplay URL is unchanged', async () => {
    const healthyIds = ['Yf7ZJ5pHU60', 'NMWE8FEfxCQ', 'blY6cuyNjrs'];
    const stuckId = 'nzix0S3Wj1M';
    await render([...healthyIds, stuckId].map((id) => tile(id)));
    const healthy: { id: string; element: HTMLIFrameElement; player: MockYouTubePlayer }[] = [];
    for (const id of healthyIds) healthy.push({ id, element: iframe(id), player: await ready(id) });
    const stuck = await ready(stuckId);
    const before = iframe(stuckId);
    const host = before.parentElement;
    const src = before.src;

    await act(async () => stuck.state(0));

    expect(iframe(stuckId)).not.toBe(before);
    expect(iframe(stuckId).src).toBe(src);
    expect(iframe(stuckId).parentElement).toBe(host);
    expect(stuck.destroy).toHaveBeenCalledOnce();
    expect(await ready(stuckId)).not.toBe(stuck);
    for (const { id, element, player } of healthy) {
      expect(iframe(id)).toBe(element);
      expect(player.destroy).not.toHaveBeenCalled();
    }
  });

  it('can rejoin the primary more than once, while preserving the three-rejoin cap', async () => {
    await render([tile('primary', { autoPlay: false })]);
    let player = await ready('primary');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = iframe('primary');
      await act(async () => player.state(0));
      expect(iframe('primary'), `rejoin ${attempt + 1}`).not.toBe(before);
      expect(iframe('primary').src).toContain('autoplay=1');
      player = await ready('primary');
      await act(async () => vi.advanceTimersByTime(30_001));
    }
    const finalIframe = iframe('primary');
    await act(async () => player.state(0));
    expect(iframe('primary')).toBe(finalIframe);
    expect(player.destroy).not.toHaveBeenCalled();
  });

  it('keeps pause, buffering, mute and hero changes from recreating a healthy tile', async () => {
    await render([tile('healthy')]);
    const player = await ready('healthy');
    const before = iframe('healthy');
    await act(async () => {
      player.state(2); // deliberate pause
      player.state(3); // buffering is not an ended event
    });
    await render([tile('healthy', { muted: false, enableKeyboard: true })]);
    expect(iframe('healthy')).toBe(before);
    expect(player.unMute).toHaveBeenCalled();
    expect(player.destroy).not.toHaveBeenCalled();
  });

  it('preserves the 30-second cooldown between iframe reloads', async () => {
    await render([tile('live')]);
    const first = await ready('live');
    await act(async () => first.state(0));
    const replacement = await ready('live');
    const before = iframe('live');
    await act(async () => {
      vi.advanceTimersByTime(29_999);
      replacement.state(0);
    });
    expect(iframe('live')).toBe(before);
    expect(replacement.destroy).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1);
      replacement.state(0);
    });
    expect(iframe('live')).not.toBe(before);
  });

  it.each([
    { isEnded: true, status: 'ended' as const },
    { status: 'scheduled' as const },
  ])('does not rejoin an archive or waiting room: %j', async (props) => {
    await render([tile('inactive', props)]);
    const player = await ready('inactive');
    const before = iframe('inactive');
    await act(async () => player.state(0));
    expect(iframe('inactive')).toBe(before);
    expect(player.destroy).not.toHaveBeenCalled();
  });

  it('stops recovery when the existing snapshot reports this stream ended', async () => {
    await render([tile('live')]);
    const player = await ready('live');
    const before = iframe('live');
    await act(async () => {
      window.dispatchEvent(new CustomEvent(STREAM_STATUS_EVENT, {
        detail: { platform: 'youtube', videoId: 'live', status: 'ended' },
      }));
      player.state(0);
    });
    expect(iframe('live')).toBe(before);
    expect(player.destroy).not.toHaveBeenCalled();
  });

  it('keeps the route mounted when YouTube internals throw reading M_ID', async () => {
    await render([tile('healthy', { enableKeyboard: true })]);
    const player = await ready('healthy');
    const before = iframe('healthy');
    player.getPlayerState.mockImplementation(() => {
      throw new TypeError("Cannot read properties of undefined (reading 'M_ID')");
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    expect(iframe('healthy')).toBe(before);
    expect(container.querySelector('[data-ts-player-host]')).not.toBeNull();
  });
});
