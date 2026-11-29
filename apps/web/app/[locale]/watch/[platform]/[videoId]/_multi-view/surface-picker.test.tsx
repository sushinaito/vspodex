// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { PlayerSurface } from '../_player-surface';
import { WatchQuickActions } from '../_quick-actions';
import { MV_ACTIVATE_EVENT, MV_EXIT_EVENT, getLatestMultiViewState, MV_TOGGLE_EVENT } from '../_multi-view-signals';
import { readLayout, writeLayout, type LiveCandidate } from './model';

// The real picker and surface together: the alias contract between them
// (picker rows and board cells matched by candidate ID) is what these check.
vi.mock('../_collaborator-refresh', () => ({ useCollaboratorRefresh: () => null }));
const poll = vi.hoisted(() => ({ run: undefined as undefined | ((signal: AbortSignal) => Promise<void>), enabled: false }));
vi.mock('@/lib/client-query', () => ({
  useVisibleInterval: (run: (signal: AbortSignal) => Promise<void>, _ms: number, options: { enabled: boolean }) => { poll.run = run; poll.enabled = options.enabled; },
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
  muted = true;
  volume = 0.5;
  play = vi.fn();
  pause = vi.fn();
  seek = vi.fn();
  getCurrentTime = () => 0;
  getDuration = () => 0;
  setMuted = vi.fn((muted: boolean) => { this.muted = muted; });
  getMuted = () => this.muted;
  setVolume = vi.fn((volume: number) => { this.volume = volume; });
  getVolume = () => this.volume;
  addEventListener = vi.fn();
  constructor(readonly containerId: string, readonly options: Record<string, unknown>) {
    MockTwitchPlayer.instances.push(this);
  }
}

const primary = {
  streamId: 'host', platform: 'youtube' as const, videoId: 'host-video',
  channelHandle: null, channelDisplayName: 'Host', thumbnailUrl: null, status: 'live' as const,
};
const hal: LiveCandidate = {
  id: 'hal-roster', platform: 'twitch', platformVideoId: '318093847', title: 'APEX', thumbnailUrl: null,
  concurrentViewers: 900, channel: { id: 'hal', slug: 'hal', displayName: '渋谷ハル', avatarUrl: null, platformHandle: 'ShibuyaHal' },
};

describe('multiview surface with the real picker', () => {
  let container: HTMLDivElement;
  let root: Root;
  let live: LiveCandidate[];
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('Twitch', { Player: MockTwitchPlayer });
    live = [];
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ items: live }) })));
    localStorage.clear();
    MockTwitchPlayer.instances = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    document.getElementById('watch-toolbar-slot')?.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function open() {
    await act(async () => root.render(
      <I18nProvider locale="en"><PlayerSurface primary={primary} /></I18nProvider>,
    ));
    await act(async () => { window.dispatchEvent(new CustomEvent(MV_TOGGLE_EVENT)); });
    await discover();
  }
  async function discover() {
    await act(async () => { await poll.run!(new AbortController().signal); });
  }
  async function submitLink(text: string) {
    const input = container.querySelector<HTMLInputElement>('.ts-mvp__link input')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-mvp__linkadd')!.click());
    return container.querySelector('.ts-mvp__linkmsg')!.textContent;
  }
  const rows = () => [...container.querySelectorAll('.ts-mvp__row')];
  const row = (name: string) => rows().find((r) => r.querySelector('.ts-mvp__name')?.textContent === name)!;
  const rowButton = (name: string, label: string) =>
    [...row(name).querySelectorAll<HTMLButtonElement>('.ts-mvp__btn')].find((b) => b.textContent?.includes(label))!;
  const pressed = (name: string) =>
    [...row(name).querySelectorAll('.ts-mvp__btn')].map((b) => b.getAttribute('aria-pressed'));
  const boardNames = () => [...container.querySelectorAll('.ts-mvp__cellname')].map((n) => n.textContent);
  const chatTile = () => container.querySelector('.ts-mv-tile--chat');
  const channelPlayers = () => MockTwitchPlayer.instances.filter((p) => p.options.channel === 'shibuyahal');

  it('keeps a screen and chat of one channel on one row after discovery renames it', async () => {
    await open();
    expect(await submitLink('https://www.twitch.tv/shibuyahal')).toBe('Added to multi-view.');
    await act(async () => rowButton('shibuyahal', 'Add chat').click());
    await act(async () => rowButton('shibuyahal', 'Screen').click());
    const chat = chatTile();
    expect(chat).not.toBeNull();
    expect(pressed('shibuyahal')).toEqual(['false', 'true']);
    // The roster now lists the channel under its broadcast ID.
    live = [hal];
    await discover();
    expect(await submitLink('twitch.tv/ShibuyaHal')).toBe('Added to multi-view.');
    // One row for the source, both kinds on it, and a preview for each.
    expect(rows().map((r) => r.querySelector('.ts-mvp__name')?.textContent)).toEqual(['Host', 'shibuyahal']);
    expect(pressed('shibuyahal')).toEqual(['true', 'true']);
    expect(boardNames()).toEqual(['Host', 'shibuyahal', 'shibuyahal']);
    // The row's Screen control removes the playing screen and leaves the chat.
    await act(async () => rowButton('shibuyahal', 'Screen').click());
    expect(pressed('shibuyahal')).toEqual(['false', 'true']);
    expect(container.querySelectorAll('.ts-mv-tile--secondary:not(.ts-mv-tile--chat)')).toHaveLength(0);
    expect(chatTile()).toBe(chat);
  });

  it('restores a mixed-alias screen and chat onto one row', async () => {
    writeLayout('host', {
      selectedItems: [
        { kind: 'chat', candidateId: 'link-tw-shibuyahal' },
        { kind: 'stream', candidateId: 'hal-roster' },
      ],
    });
    live = [hal];
    await open();
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-mvp__notice .ts-mvp__clear')!.click());
    expect(pressed('shibuyahal')).toEqual(['true', 'true']);
    expect(boardNames()).toEqual(['Host', 'shibuyahal', 'shibuyahal']);
    expect(rows().some((r) => r.textContent?.includes('渋谷ハル'))).toBe(false);
  });

  it('keeps a restored mixed-alias pair on one row when discovery arrives after the restore', async () => {
    writeLayout('host', {
      selectedItems: [
        { kind: 'chat', candidateId: 'link-tw-shibuyahal' },
        { kind: 'stream', candidateId: 'hal-roster' },
      ],
    });
    await open();
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-mvp__notice .ts-mvp__clear')!.click());
    const chat = chatTile();
    expect(chat).not.toBeNull();
    // The roster row only now becomes resolvable, after the restore ran.
    live = [hal];
    await discover();
    expect(container.querySelectorAll('.ts-mv-tile--secondary:not(.ts-mv-tile--chat)')).toHaveLength(1);
    expect(rows().map((r) => r.querySelector('.ts-mvp__name')?.textContent)).toEqual(['Host', 'shibuyahal']);
    expect(pressed('shibuyahal')).toEqual(['true', 'true']);
    expect(boardNames()).toEqual(['Host', 'shibuyahal', 'shibuyahal']);
    await act(async () => rowButton('shibuyahal', 'Screen').click());
    expect(container.querySelectorAll('.ts-mv-tile--secondary:not(.ts-mv-tile--chat)')).toHaveLength(0);
    expect(pressed('shibuyahal')).toEqual(['false', 'true']);
    expect(chatTile()).toBe(chat);
  });

  it('keeps the same Twitch player, audio and volume when discovery lists a pasted channel', async () => {
    await open();
    await submitLink('https://www.twitch.tv/shibuyahal');
    const [player] = channelPlayers();
    expect(player).toBeDefined();
    const host = document.getElementById(player!.containerId);
    expect(host).not.toBeNull();
    // Native controls changed volume and audio; discovery must not reset them.
    player!.volume = 0.37;
    player!.muted = false;
    const muteCalls = player!.setMuted.mock.calls.length;
    live = [hal];
    await discover();
    expect(await submitLink('twitch.tv/shibuyahal')).toBe('That stream is already on screen.');
    expect(channelPlayers()).toEqual([player]);
    expect(document.getElementById(player!.containerId)).toBe(host);
    expect(host!.isConnected).toBe(true);
    expect(player!.volume).toBe(0.37);
    expect(player!.muted).toBe(false);
    expect(player!.setMuted.mock.calls.length).toBe(muteCalls);
  });

  it.each(['default', 'theater'] as const)('cancels unresolved restored selections when choosing %s before discovery completes', async (layout) => {
    writeLayout('host', { selectedItems: [{ kind: 'stream', candidateId: hal.id }] });
    const slot = document.createElement('div');
    slot.id = 'watch-toolbar-slot';
    document.body.appendChild(slot);
    await act(async () => root.render(
      <I18nProvider locale="en"><div id="watch-shell">
        <PlayerSurface primary={primary} /><WatchQuickActions hasChat />
      </div></I18nProvider>,
    ));
    await act(async () => slot.querySelector<HTMLButtonElement>('[data-quick-action="multiview"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-mvp__notice .ts-mvp__clear')!.click());
    const hostFrame = container.querySelector('iframe');
    expect(getLatestMultiViewState()?.selectedCount).toBe(1);
    expect(getLatestMultiViewState()?.isActive).toBe(false);
    let release!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }));
    const pending = poll.run!(new AbortController().signal);
    await act(async () => slot.querySelector<HTMLButtonElement>(`[data-quick-action="${layout}"]`)!.click());
    const exited = getLatestMultiViewState();
    const pollingAfterExit = poll.enabled;
    await act(async () => {
      release({ ok: true, json: async () => ({ items: [hal] }) } as Response);
      await pending;
    });
    expect(exited?.selectedCount).toBe(0);
    expect(exited?.panelOpen).toBe(false);
    expect(pollingAfterExit).toBe(false);
    expect(poll.enabled).toBe(false);
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(1);
    expect(container.querySelector('iframe')).toBe(hostFrame);
    expect(document.body.classList.contains('theater-mode')).toBe(layout === 'theater');
    expect(readLayout('host').selectedItems).toEqual([{ kind: 'stream', candidateId: hal.id }]);
  });

  it('restores a paused discovery-only guest and its split after ranking changes, then releases it on clear', async () => {
    live = [hal];
    await open();
    await act(async () => rowButton('渋谷ハル', 'Add screen').click());
    const hostFrame = container.querySelector('iframe');
    const hostTile = container.querySelector<HTMLElement>('.ts-mv-tile--primary')!;
    vi.spyOn(hostTile, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 600, height: 600 } as DOMRect);
    await act(async () => {
      const drop = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 300, clientY: 50 });
      Object.defineProperty(drop, 'dataTransfer', { value: { getData: () => 'stream:hal-roster' } });
      hostTile.dispatchEvent(drop);
    });
    const saved = readLayout('host');
    const geometry = [...container.querySelectorAll<HTMLElement>('.ts-mv-tile')].map((tile) => tile.style.cssText);
    live = [];
    await discover();
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(2);
    await act(async () => window.dispatchEvent(new Event(MV_EXIT_EVENT)));
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(1);
    expect(poll.enabled).toBe(false);
    await act(async () => window.dispatchEvent(new Event(MV_TOGGLE_EVENT)));
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-mvp__notice .ts-mvp__clear')!.click());
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(2);
    expect(container.querySelector('iframe')).toBe(hostFrame);
    // Restoring re-saves the same layout; only its timestamp moves.
    expect(readLayout('host')).toEqual({ ...saved, savedAt: expect.any(Number) });
    expect([...container.querySelectorAll<HTMLElement>('.ts-mv-tile')].map((tile) => tile.style.cssText)).toEqual(geometry);
    await act(async () => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Clear other windows')!.click());
    await act(async () => window.dispatchEvent(new CustomEvent(MV_ACTIVATE_EVENT, { detail: {
      primaryStreamId: 'host', items: [{ kind: 'stream', candidateId: hal.id }],
    } })));
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(1);
  });
});
