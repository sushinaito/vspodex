// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { PlayerSurface, type PrimaryStream } from '../_player-surface';
import { MV_TOGGLE_EVENT } from '../_multi-view-signals';
import { STREAM_STATUS_EVENT } from '@/components/stream-live-state';

// Twitch pauses a player the page started (multi-view's own play request,
// or the k key) as soon as anything covers it, and the docked multi-view
// picker covers the tiles. Measured with real players on 2026-10-09: both
// tiles paused about 0.3–0.6 s after the picker reopened and stayed paused
// after it closed. These drive the real surface, picker and player against
// a scripted Twitch SDK.
vi.mock('../_collaborator-refresh', () => ({ useCollaboratorRefresh: () => null }));
const poll = vi.hoisted(() => ({ run: undefined as undefined | ((signal: AbortSignal) => Promise<void>) }));
vi.mock('@/lib/client-query', () => ({
  useVisibleInterval: (run: (signal: AbortSignal) => Promise<void>) => { poll.run = run; },
}));
vi.mock('@/lib/usage/client', () => ({ trackUsage: vi.fn() }));
vi.mock('@/lib/usage/exposure', () => ({ useUsageExposure: () => {} }));
vi.mock('../_description', () => ({ SEEK_EVENT: 'tsubaki:seek' }));
vi.mock('@/lib/youtube/iframe-api', () => ({ loadYouTubeIframeApi: () => new Promise(() => {}) }));

class MockTwitchPlayer {
  static instances: MockTwitchPlayer[] = [];
  static READY = 'ready';
  static PLAY = 'play';
  static PLAYING = 'playing';
  static PLAYBACK_BLOCKED = 'blocked';
  static PAUSE = 'pause';
  static ENDED = 'ended';
  static ONLINE = 'online';
  listeners = new Map<string, Array<() => void>>();
  muted = false;
  play = vi.fn();
  pause = vi.fn();
  seek = vi.fn();
  getCurrentTime = () => 0;
  getDuration = () => 0;
  setMuted = vi.fn((muted: boolean) => { this.muted = muted; });
  getMuted = () => this.muted;
  setVolume = vi.fn();
  getVolume = () => 0.5;
  addEventListener = vi.fn((name: string, cb: () => void) => {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), cb]);
  });
  constructor(readonly containerId: string, readonly options: Record<string, unknown>) {
    MockTwitchPlayer.instances.push(this);
    // The SDK puts its iframe inside the container; the viewer clicking the
    // player's own controls moves focus into it.
    const frame = document.createElement('iframe');
    frame.title = String(options.channel ?? options.video);
    document.getElementById(containerId)?.append(frame);
  }
  emit(name: string) {
    for (const cb of this.listeners.get(name) ?? []) cb();
  }
}

const host: PrimaryStream = {
  streamId: 'host', platform: 'twitch', videoId: '318093847', channelHandle: 'hostchan',
  channelDisplayName: 'Host', thumbnailUrl: null, status: 'live',
};

describe('Twitch tiles the docked picker paused', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('Twitch', { Player: MockTwitchPlayer });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ items: [] }) })));
    localStorage.clear();
    MockTwitchPlayer.instances = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const player = (channel: string) => MockTwitchPlayer.instances.find((p) => p.options.channel === channel)!;
  const frameOf = (channel: string) => document.getElementById(player(channel).containerId)!.querySelector('iframe')!;
  async function flush() {
    // The SDK loads behind a promise; let its `then` construct the players.
    for (let i = 0; i < 3; i++) await act(async () => { await Promise.resolve(); });
  }
  async function wait(ms: number) {
    await act(async () => { vi.advanceTimersByTime(ms); });
  }
  async function togglePicker() {
    await act(async () => { window.dispatchEvent(new CustomEvent(MV_TOGGLE_EVENT)); });
  }
  async function closePicker() {
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-mvp__close')!.click());
  }
  async function emit(channel: string, event: string) {
    await act(async () => player(channel).emit(event));
  }
  async function pressK() {
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true })); });
  }
  async function addLink(text: string) {
    const input = container.querySelector<HTMLInputElement>('.ts-mvp__link input')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-mvp__linkadd')!.click());
  }
  /** Host and one pasted Twitch channel on the board, both playing after multi-view's start request. */
  async function playingBoard() {
    await act(async () => root.render(<I18nProvider locale="en"><PlayerSurface primary={host} /></I18nProvider>));
    await flush();
    await togglePicker();
    await addLink('https://www.twitch.tv/guestchan');
    await flush();
    await closePicker();
    expect(player('hostchan').play).toHaveBeenCalled();
    expect(player('guestchan').play).toHaveBeenCalled();
    await emit('hostchan', 'play');
    await emit('guestchan', 'play');
    // Let multi-view's own start retries run out, then start from zero.
    await wait(5000);
    for (const p of MockTwitchPlayer.instances) { p.play.mockClear(); p.pause.mockClear(); }
  }

  it('plays every tile Twitch paused under the picker once it closes, and nothing while it is open', async () => {
    await playingBoard();
    await togglePicker();
    // Twitch's visibility rule pauses both covered tiles.
    await emit('hostchan', 'pause');
    await emit('guestchan', 'pause');
    await wait(3000);
    expect(player('hostchan').play).not.toHaveBeenCalled();
    expect(player('guestchan').play).not.toHaveBeenCalled();
    await closePicker();
    expect(player('hostchan').play).toHaveBeenCalledTimes(1);
    expect(player('guestchan').play).toHaveBeenCalledTimes(1);
    // Twitch's delayed visibility check can still refuse the first request:
    // the host has started by the retry, the guest has not.
    await emit('hostchan', 'play');
    await wait(1100);
    expect(player('hostchan').play).toHaveBeenCalledTimes(1);
    expect(player('guestchan').play).toHaveBeenCalledTimes(2);
    await emit('guestchan', 'play');
    await wait(3000);
    expect(player('guestchan').play).toHaveBeenCalledTimes(2);
  });

  it('keeps each tile’s audio as it is when it plays again', async () => {
    await playingBoard();
    // The viewer muted the host with Twitch's own control: the player knows,
    // the board's mute state does not.
    player('hostchan').muted = true;
    await togglePicker();
    await emit('hostchan', 'pause');
    await emit('guestchan', 'pause');
    player('hostchan').setMuted.mockClear();
    player('guestchan').setMuted.mockClear();
    await closePicker();
    expect(player('hostchan').play).toHaveBeenCalled();
    expect(player('hostchan').setMuted).not.toHaveBeenCalled();
    expect(player('guestchan').setMuted).not.toHaveBeenCalled();
    expect(player('hostchan').muted).toBe(true);
    expect(player('guestchan').muted).toBe(true);
  });

  it('keeps the single-view player muted when the viewer muted it with m', async () => {
    await act(async () => root.render(<I18nProvider locale="en"><PlayerSurface primary={host} /></I18nProvider>));
    await flush();
    await pressK();
    await emit('hostchan', 'play');
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true })); });
    expect(player('hostchan').muted).toBe(true);
    player('hostchan').play.mockClear();
    await togglePicker();
    await emit('hostchan', 'pause');
    await closePicker();
    expect(player('hostchan').play).toHaveBeenCalledTimes(1);
    expect(player('hostchan').muted).toBe(true);
  });

  it('plays a tile again when the viewer’s earlier keyboard pause was already undone', async () => {
    await playingBoard();
    await pressK();
    await emit('hostchan', 'pause');
    await wait(300);
    // The viewer starts it again with k, and it plays.
    await pressK();
    await emit('hostchan', 'play');
    player('hostchan').play.mockClear();
    await wait(100);
    await togglePicker();
    await wait(400);
    // Still within two seconds of the old pause request.
    await emit('hostchan', 'pause');
    await closePicker();
    expect(player('hostchan').play).toHaveBeenCalledTimes(1);
  });

  it('does not play again a tile the viewer paused with the keyboard while the picker was open', async () => {
    await playingBoard();
    await togglePicker();
    await pressK();
    // The k key reaches the main tile, the host.
    expect(player('hostchan').pause).toHaveBeenCalledTimes(1);
    await emit('hostchan', 'pause');
    await emit('guestchan', 'pause');
    await closePicker();
    await wait(3000);
    expect(player('hostchan').play).not.toHaveBeenCalled();
    expect(player('guestchan').play).toHaveBeenCalled();
  });

  it('does not play again a tile the viewer paused in the player’s own controls while the picker was open', async () => {
    await playingBoard();
    await togglePicker();
    // A click on Twitch's pause button moves focus into that player's frame.
    frameOf('guestchan').focus();
    expect(document.activeElement).toBe(frameOf('guestchan'));
    await emit('guestchan', 'pause');
    await emit('hostchan', 'pause');
    await closePicker();
    await wait(3000);
    expect(player('guestchan').play).not.toHaveBeenCalled();
    expect(player('hostchan').play).toHaveBeenCalled();
  });

  it('does not play a tile that was already paused when the picker opened', async () => {
    await playingBoard();
    await emit('guestchan', 'pause');
    await togglePicker();
    await emit('hostchan', 'pause');
    await closePicker();
    await wait(3000);
    expect(player('guestchan').play).not.toHaveBeenCalled();
    expect(player('hostchan').play).toHaveBeenCalled();
  });

  it('plays a tile whose pause from Twitch lands just after a quick open and close', async () => {
    await playingBoard();
    await togglePicker();
    await closePicker();
    // Twitch reports visibility on a one-second delay.
    await wait(400);
    await emit('guestchan', 'pause');
    expect(player('guestchan').play).toHaveBeenCalledTimes(1);
    await wait(1100);
    expect(player('guestchan').play).toHaveBeenCalledTimes(2);
  });

  it('leaves alone a pause long after the picker closed', async () => {
    await playingBoard();
    await togglePicker();
    await closePicker();
    await wait(5000);
    await emit('guestchan', 'pause');
    await wait(3000);
    expect(player('guestchan').play).not.toHaveBeenCalled();
  });

  it('does not play a tile again on a later open and close once it has resumed', async () => {
    await playingBoard();
    await togglePicker();
    await emit('guestchan', 'pause');
    await closePicker();
    await emit('guestchan', 'play');
    await wait(3000);
    player('guestchan').play.mockClear();
    // The viewer pauses it outside the picker, then opens and closes the picker.
    frameOf('guestchan').focus();
    await emit('guestchan', 'pause');
    (document.activeElement as HTMLElement | null)?.blur();
    await wait(3000);
    await togglePicker();
    await closePicker();
    await wait(3000);
    expect(player('guestchan').play).not.toHaveBeenCalled();
  });

  it('leaves a pause from before a rebuild to the old player', async () => {
    // A scheduled stream's player is rebuilt when it goes live.
    await act(async () => root.render(<I18nProvider locale="en"><PlayerSurface primary={{ ...host, status: 'scheduled' }} /></I18nProvider>));
    await flush();
    const before = player('hostchan');
    await pressK();
    await emit('hostchan', 'play');
    await togglePicker();
    await act(async () => before.emit('pause'));
    await act(async () => { window.dispatchEvent(new CustomEvent(STREAM_STATUS_EVENT, { detail: { platform: 'twitch', videoId: host.videoId, status: 'live' } })); });
    await flush();
    const rebuilt = MockTwitchPlayer.instances.at(-1)!;
    expect(rebuilt).not.toBe(before);
    await closePicker();
    await wait(3000);
    expect(rebuilt.play).not.toHaveBeenCalled();
  });

  it('plays the single-view player again when the picker paused it', async () => {
    await act(async () => root.render(<I18nProvider locale="en"><PlayerSurface primary={host} /></I18nProvider>));
    await flush();
    // The viewer starts the stream with k: a play the page made.
    await pressK();
    expect(player('hostchan').play).toHaveBeenCalledTimes(1);
    await emit('hostchan', 'play');
    player('hostchan').play.mockClear();
    await togglePicker();
    await emit('hostchan', 'pause');
    await wait(2000);
    expect(player('hostchan').play).not.toHaveBeenCalled();
    await closePicker();
    expect(player('hostchan').play).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(1);
  });
});
