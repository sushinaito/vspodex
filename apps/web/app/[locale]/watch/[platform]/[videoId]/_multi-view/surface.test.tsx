// @vitest-environment jsdom

import { act, Profiler, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import type { MultiViewPicker } from '@/components/multi-view-picker';
import type { YouTubeIframePlayer, YouTubePlayerConstructorOptions } from '@/lib/youtube/iframe-api';
import { MultiViewSuggestBanner } from '../_multi-view-suggest-banner';
import { defaultPaneLayout, measurePaneLayout, paneKeys, splitPane, type PaneDropZone } from '@/lib/multi-view-layout';
import { writeUiPrefs } from '@/lib/preferences/ui-prefs';
import { PlayerSurface } from '../_player-surface';
import type { CollabSnapshot } from '@/lib/collaborators/refresh';
import { MV_ACTIVATE_EVENT, MV_EXIT_EVENT, MV_TOGGLE_EVENT } from '../_multi-view-signals';
import { PRIMARY_TILE_KEY, externalToCandidate, readLayout, writeLayout, type LiveCandidate, type SelectedItem } from './model';

const refresh = vi.hoisted(() => ({current: null as {snapshot: CollabSnapshot | null; ended: boolean} | null}));
vi.mock('../_collaborator-refresh', () => ({useCollaboratorRefresh: () => refresh.current}));

const poll = vi.hoisted(() => ({ run: undefined as undefined | ((signal: AbortSignal) => Promise<void>), enabled: undefined as boolean | undefined }));
vi.mock('@/lib/client-query', () => ({
  useVisibleInterval: (run: (signal: AbortSignal) => Promise<void>, _ms: number, options?: { enabled?: boolean }) => {
    poll.run = run;
    poll.enabled = options?.enabled;
  },
}));
vi.mock('../_description', () => ({ SEEK_EVENT: 'tsubaki:seek' }));
vi.mock('@/lib/youtube/iframe-api', () => ({
  loadYouTubeIframeApi: async () => ({ Player: MockYouTubePlayer }),
}));
let pickerProps: ComponentProps<typeof MultiViewPicker>;
vi.mock('@/components/multi-view-picker', () => ({
  MultiViewPicker: (props: ComponentProps<typeof MultiViewPicker>) => {
    pickerProps = props;
    return <div>{props.notice}{props.listTools}</div>;
  },
}));

// Exercise real surface/player state and iframe lifecycle; replace only the
// SDK and picker input boundary. No network or production data is needed.
class MockYouTubePlayer {
  static instances: MockYouTubePlayer[] = [];
  muted = false;
  volume = 100;
  mute = vi.fn(() => { this.muted = true; });
  unMute = vi.fn(() => { this.muted = false; });
  playVideo = vi.fn();
  getCurrentTime = vi.fn(() => 120);
  seekTo = vi.fn();
  isMuted = vi.fn(() => this.muted);
  getVolume = vi.fn(() => this.volume);
  setVolume = vi.fn((value: number) => { this.volume = value; });
  destroy = vi.fn(() => this.iframe.remove());
  static videoDataFor: ((src: string) => { title?: string; author?: string; isLive?: boolean } | undefined) | undefined;
  getVideoData = vi.fn(() => MockYouTubePlayer.videoDataFor?.(this.iframe.src) ?? {});
  state = -1;
  getPlayerState = vi.fn(() => this.state);
  constructor(readonly iframe: HTMLIFrameElement, readonly options: YouTubePlayerConstructorOptions) {
    MockYouTubePlayer.instances.push(this);
  }
  ready() {
    this.options.events?.onReady?.({ target: this as unknown as YouTubeIframePlayer });
  }
}

const primary = {
  streamId: 'host', platform: 'youtube' as const, videoId: 'host-video',
  channelHandle: null, channelDisplayName: 'Host', thumbnailUrl: null, status: 'live' as const,
};
const candidates: LiveCandidate[] = ['guest', 'other'].map((id) => ({
  id, platform: 'youtube', platformVideoId: `${id}-video`, title: id,
  thumbnailUrl: null, concurrentViewers: 1,
  channel: { id, slug: id, displayName: id, avatarUrl: null, platformHandle: null },
}));
const selection: SelectedItem[] = candidates.map(({ id }) => ({ kind: 'stream', candidateId: id }));
const hostItem = { kind: 'stream' as const, candidateId: 'host' };

describe('multiview audio follows streams', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    localStorage.clear();
    refresh.current = null;
    MockYouTubePlayer.instances = [];
    MockYouTubePlayer.videoDataFor = undefined;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
  async function render(initialActivation?: SelectedItem[], extraCandidates = candidates) {
    await act(async () => root.render(
      <I18nProvider locale="en">
        <PlayerSurface primary={primary} extraCandidates={extraCandidates} initialActivation={initialActivation} />
      </I18nProvider>,
    ));
  }
  async function emit(name: string, detail?: unknown) {
    await act(async () => { window.dispatchEvent(new CustomEvent(name, { detail })); });
  }
  function tile(id: string) {
    return container.querySelector(`iframe[src*="/embed/${id}-video?"]`)!.closest<HTMLDivElement>('.ts-mv-tile')!;
  }
  async function click(id: string, selector: string) {
    await act(async () => tile(id).querySelector<HTMLButtonElement>(selector)!.click());
  }
  function expectAudio(audible: string[]) {
    for (const id of ['host', 'guest', 'other']) {
      expect(tile(id).querySelector('.ts-mv-tile__mute')!.getAttribute('aria-pressed'), id)
        .toBe(String(audible.includes(id)));
    }
  }
  async function readyPlayers() {
    for (const iframe of container.querySelectorAll('iframe')) {
      await act(async () => { iframe.dispatchEvent(new Event('load')); });
    }
    await act(async () => { MockYouTubePlayer.instances.forEach((p) => p.ready()); });
    return [...MockYouTubePlayer.instances];
  }

  async function renderSuggestions(ids: string[], initialActivation: SelectedItem[] = [selection[0]!], allowInitialEntry = true) {
    await act(async () => root.render(
      <I18nProvider locale="en">
        <MultiViewSuggestBanner primaryStreamId="host" allowInitialEntry={allowInitialEntry} collaborators={ids.map((streamId) => ({ streamId, displayName: streamId, avatarUrl: null }))} />
        <PlayerSurface primary={primary} extraCandidates={candidates} initialActivation={initialActivation} />
      </I18nProvider>,
    ));
  }

  async function splitMain(edge: PaneDropZone) {
    vi.spyOn(tile('host'), 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 600, height: 600 } as DOMRect);
    await act(async () => {
      const drop = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: edge === 'left' ? 50 : edge === 'right' ? 550 : 300, clientY: edge === 'top' ? 50 : edge === 'bottom' ? 550 : 300 });
      Object.defineProperty(drop, 'dataTransfer', { value: { getData: () => 'stream:guest' } });
      tile('host').dispatchEvent(drop);
    });
  }

  it.each(['top', 'bottom'] as const)('splits the main cell at the %s without recreating players or changing audio', async edge => {
    await render(selection);
    const players = await readyPlayers();
    players.forEach(p => { p.volume = 37; });
    const frames = [...container.querySelectorAll('iframe')];
    await splitMain(edge);
    expect(tile('host').style.left).toBe(tile('guest').style.left);
    expect(tile('host').style.top).not.toBe(tile('guest').style.top);
    expect(paneKeys(readLayout('host').layout!).sort()).toEqual(['primary', 'stream:guest', 'stream:other']);
    const divider = [...container.querySelectorAll('[aria-label="Resize rows"]')].at(-1)!;
    await act(async () => divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
    expect(divider.getAttribute('aria-valuenow')).toBe('52');
    expectAudio(['host']);
    expect([...container.querySelectorAll('iframe')]).toEqual(frames);
    players.forEach(p => { expect(p.destroy).not.toHaveBeenCalled(); expect(p.volume).toBe(37); expect(p.seekTo).not.toHaveBeenCalled(); });
    await act(async () => [...container.querySelectorAll('button')].find(b => b.textContent === 'Reset layout')!.click());
    // The default puts the main window alone in the full-width top row.
    expect(tile('host').style.top).toBe('calc(0% + 0px)');
    expect(tile('host').style.width).not.toBe(tile('guest').style.width);
    expect([...container.querySelectorAll('iframe')]).toEqual(frames);
  });

  it.each(['left', 'right'] as const)('accepts a direct %s drop without remounting or changing audio', async edge => {
    await render(selection);
    const players = await readyPlayers();
    const frames = [...container.querySelectorAll('iframe')];
    await splitMain('bottom');
    await splitMain(edge);
    expect(tile('host').style.left).not.toBe(tile('guest').style.left);
    expect(tile('host').style.top).toBe(tile('guest').style.top);
    expect([...container.querySelectorAll('iframe')]).toEqual(frames);
    players.forEach(p => expect(p.destroy).not.toHaveBeenCalled());
    expectAudio(['host']);
  });

  it('swaps two windows in place when dropped in the centre, keeping players', async () => {
    await render(selection);
    const players = await readyPlayers();
    const frames = [...container.querySelectorAll('iframe')];
    const before = { host: tile('host').style.cssText, guest: tile('guest').style.cssText };
    await splitMain('center');
    expect(tile('host').style.cssText).toBe(before.guest);
    expect(tile('guest').style.cssText).toBe(before.host);
    expect([...container.querySelectorAll('iframe')]).toEqual(frames);
    players.forEach(p => expect(p.destroy).not.toHaveBeenCalled());
  });

  it('gives a chat tile tabs for every stream on the board', async () => {
    await render([...selection, { kind: 'chat', candidateId: 'guest' }]);
    const chatTile = container.querySelector('.ts-mv-tile--chat')!;
    const tabs = [...chatTile.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(3);
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    await act(async () => (tabs[1] as HTMLButtonElement).click());
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
    expect(chatTile.querySelector('.ts-mv-tile__name')!.textContent).not.toContain('guest');
  });

  it('moves the board controls into the header slot instead of a row above the board', async () => {
    const slot = document.createElement('div');
    slot.id = 'watch-toolbar-slot';
    document.body.appendChild(slot);
    try {
      await render(selection);
      expect(container.querySelector('.ts-mv-layout-toolbar')).toBeNull();
      const hide = slot.querySelector('button[aria-label="Hide header"]') as HTMLButtonElement;
      expect(hide).not.toBeNull();
      await act(async () => hide.click());
      expect(document.body.classList.contains('mv-header-hidden')).toBe(true);
      const show = container.querySelector('button[aria-label="Show header"]') as HTMLButtonElement;
      await act(async () => show.click());
      expect(document.body.classList.contains('mv-header-hidden')).toBe(false);
    } finally {
      slot.remove();
      window.localStorage.clear();
    }
  });

  it('swaps a full four-window column through the picker, then accepts a sideways split', async () => {
    const fourSelection: SelectedItem[] = [...selection, { kind: 'chat', candidateId: 'host' }];
    await render(fourSelection);
    const frames = [...container.querySelectorAll('iframe')];
    await emit(MV_TOGGLE_EVENT);
    await act(async () => pickerProps.onSplit!(selection[0]!, hostItem, 'bottom'));
    await act(async () => pickerProps.onSplit!(fourSelection[2]!, selection[1]!, 'bottom'));
    const before = measurePaneLayout(pickerProps.layout!).tiles;
    vi.spyOn(tile('host'), 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 600, height: 600 } as DOMRect);
    const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn(), getData: () => 'stream:other' };
    const drag = async (target: HTMLElement, name: string, clientX: number, clientY: number) => act(async () => {
      const event = new MouseEvent(name, { bubbles: true, cancelable: true, clientX, clientY });
      Object.defineProperty(event, 'dataTransfer', { value: transfer });
      target.dispatchEvent(event);
    });
    await drag(tile('other'), 'dragstart', 300, 300);
    await drag(tile('host'), 'dragover', 300, 50);
    expect(tile('host').querySelector('.ts-mv-dropzones [data-swap="true"]')?.textContent).toBe('Swap positions (4-window line limit)');
    await drag(tile('host'), 'dragover', 50, 300);
    expect(tile('host').querySelector('.ts-mv-dropzones [data-edge="left"][data-swap="false"]')?.textContent).toBe('Place left of this window');
    await drag(tile('host'), 'drop', 300, 50);
    const after = measurePaneLayout(pickerProps.layout!).tiles;
    expect(after['stream:other']).toEqual(before['stream:host']);
    expect(after['stream:host']).toEqual(before['stream:other']);
    expect(after['stream:guest']).toEqual(before['stream:guest']);
    await act(async () => pickerProps.onSplit!(selection[0]!, hostItem, 'left'));
    expect(tile('host').style.left).not.toBe(tile('guest').style.left);
    expect(tile('host').style.top).toBe(tile('guest').style.top);
    expect([...container.querySelectorAll('iframe')]).toEqual(frames);
    expectAudio(['host']);
  });

  it('splits non-primary targets repeatedly through the picker without changing playback', async () => {
    await render(selection);
    const players = await readyPlayers();
    const frames = [...container.querySelectorAll('iframe')];
    await splitMain('bottom');
    await emit(MV_TOGGLE_EVENT);
    await act(async () => pickerProps.onSplit!(selection[1]!, selection[0]!, 'bottom'));
    expect(tile('guest').style.left).toBe(tile('other').style.left);
    expect(tile('guest').style.top).not.toBe(tile('other').style.top);
    expect(paneKeys(pickerProps.layout!).sort()).toEqual(['stream:guest', 'stream:host', 'stream:other']);
    expect([...container.querySelectorAll('iframe')]).toEqual(frames);
    players.forEach(p => expect(p.destroy).not.toHaveBeenCalled());
    expectAudio(['host']);
  });

  it('restores saved splits only after opting in and closes a removed pane gap', async () => {
    const order = [PRIMARY_TILE_KEY, 'stream:guest', 'stream:other'];
    writeLayout('host', { selectedItems: selection, order,
      layout: splitPane(defaultPaneLayout(order), 'stream:guest', PRIMARY_TILE_KEY, 'top') });
    await render();
    expect(container.querySelectorAll('iframe')).toHaveLength(1);
    await emit(MV_TOGGLE_EVENT);
    await act(async () => container.querySelector<HTMLButtonElement>('button.ts-mvp__clear')!.click());
    expect(tile('host').style.left).toBe(tile('guest').style.left);
    await click('guest', '.ts-mv-tile__close');
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(2);
    expect(paneKeys(readLayout('host').layout!).sort()).toEqual(['primary', 'stream:other']);
  });

  it('pauses from the layout switch without discarding the stored split, then restores it', async () => {
    const order = [PRIMARY_TILE_KEY, 'stream:guest', 'stream:other'];
    writeLayout('host', { selectedItems: selection, order,
      layout: splitPane(defaultPaneLayout(order), 'stream:guest', PRIMARY_TILE_KEY, 'top') });
    await render();
    await emit(MV_TOGGLE_EVENT);
    await act(async () => container.querySelector<HTMLButtonElement>('button.ts-mvp__clear')!.click());
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(3);
    const hostFrame = tile('host').querySelector('iframe');

    await emit(MV_EXIT_EVENT);
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(1);
    expect(container.querySelector('iframe')).toBe(hostFrame);
    expect(readLayout('host').selectedItems).toEqual(selection);

    await emit(MV_TOGGLE_EVENT);
    await act(async () => container.querySelector<HTMLButtonElement>('button.ts-mvp__clear')!.click());
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(3);
    expect(tile('host').style.left).toBe(tile('guest').style.left);
  });

  it('ignores the layout switch exit when multiview is not active', async () => {
    await render();
    await emit(MV_EXIT_EVENT);
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(1);
    expect(localStorage.getItem('multi-view:layout:host')).toBeNull();
  });

  it('keeps the management button in the surface and supports picker edits there', async () => {
    await render(selection);
    const button = container.querySelector<HTMLButtonElement>('.ts-mv-layout-toolbar [aria-expanded]')!;
    expect(button.getAttribute('aria-label')).toBe('Manage multi-view windows (3 windows active)');
    await act(async () => button.click());
    expect(button.getAttribute('aria-expanded')).toBe('true');
    await act(async () => pickerProps.onChange([hostItem, selection[0]!]));
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(2);
    await act(async () => pickerProps.onClose());
    expect(container.querySelector('.ts-mv-layout-toolbar [aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
  });

  it('resizes with arrow keys without seeking or changing the active player volume', async () => {
    await render(selection);
    const players = await readyPlayers();
    const host = players.find((p) => p.iframe.src.includes('/host-video?'))!;
    const hostFrame = host.iframe;
    // Establish that the real player shortcut listener is active.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    });
    expect(host.seekTo).toHaveBeenCalledWith(125, true);
    expect(host.setVolume).toHaveBeenCalledWith(95);
    host.seekTo.mockClear();
    host.setVolume.mockClear();
    for (const [label, key] of [['Resize columns', 'ArrowRight'], ['Resize rows', 'ArrowDown']]) {
      const divider = container.querySelector(`[role="separator"][aria-label="${label}"]`)!;
      const before = Number(divider.getAttribute('aria-valuenow'));
      await act(async () => {
        divider.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      });
      expect(Number(divider.getAttribute('aria-valuenow'))).toBe(before + 2);
    }
    expect(host.seekTo).not.toHaveBeenCalled();
    expect(host.setVolume).not.toHaveBeenCalled();
    expect(host.iframe).toBe(hostFrame);
    expect(host.destroy).not.toHaveBeenCalled();
  });

  it('settles external retention across refresh and restart, preserving one tile and excluding replacement suggestions', async () => {
    let renders = 0;
    const external = {streamId: 'broadcast-A', externalStreamerId: 'person', platform: 'youtube' as const,
      platformVideoId: 'A-video', title: 'Guest A', thumbnailUrl: null, status: 'live' as const,
      displayName: 'Guest', avatarUrl: null, channelHandle: null};
    const renderExternal = async (candidate = external) => act(async () => root.render(
      <I18nProvider locale="en">
        <MultiViewSuggestBanner primaryStreamId="host" collaborators={[{streamId: candidate.streamId, displayName: 'Guest', avatarUrl: null}]} />
        <Profiler id="retention" onRender={() => { if (++renders > 40) throw new Error('Retention did not settle'); }}>
          <PlayerSurface primary={primary} externalCandidates={[candidate]} extraCandidates={[externalToCandidate(external)]} />
        </Profiler>
      </I18nProvider>,
    ));
    await renderExternal();
    await emit(MV_ACTIVATE_EVENT, {primaryStreamId: 'host', items: [{kind: 'stream', candidateId: 'broadcast-A'}]});
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(2);
    const hostFrame = container.querySelector('iframe[src*="host-video"]');
    const guestTile = container.querySelector('iframe[src*="A-video"]')!.closest('.ts-mv-tile');
    await act(async () => guestTile!.querySelector<HTMLButtonElement>('.ts-mv-tile__mute')!.click());
    await renderExternal({...external});
    expect(container.querySelector('iframe[src*="A-video"]')!.closest('.ts-mv-tile')).toBe(guestTile);
    const restarted = {...external, streamId: 'broadcast-B', platformVideoId: 'B-video', title: 'Guest B'};
    await renderExternal(restarted);
    await renderExternal({...restarted});
    expect(container.querySelector('iframe[src*="B-video"]')!.closest('.ts-mv-tile')).toBe(guestTile);
    expect(guestTile!.querySelector('.ts-mv-tile__mute')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('.ts-watch-mv-suggest')).toBeNull();
    // An already dispatched/stale suggestion is also rejected at the input boundary.
    await emit(MV_ACTIVATE_EVENT, {primaryStreamId: 'host', mode: 'append', items: [{kind: 'stream', candidateId: 'broadcast-B'}]});
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(2);
    expect(container.querySelectorAll('iframe[src*="B-video"]')).toHaveLength(1);
    expect(container.querySelector('iframe[src*="host-video"]')).toBe(hostFrame);
    await emit(MV_TOGGLE_EVENT);
    expect(pickerProps.candidates.filter(c => c.id === 'broadcast-A' || c.id === 'broadcast-B')).toHaveLength(1);
    expect(renders).toBeLessThan(30);
    await act(async () => pickerProps.onChange([{kind: 'stream', candidateId: 'host'},
      {kind: 'stream', candidateId: 'broadcast-A'}, {kind: 'stream', candidateId: 'broadcast-B'}]));
    expect(container.querySelectorAll('iframe[src*="B-video"]')).toHaveLength(1);
  });

  it("follows a selected guest from another member's stream to its restarted broadcast", async () => {
    const guestA = { streamId: 'broadcast-A', externalStreamerId: 'person', platform: 'youtube', platformVideoId: 'A-video',
      title: 'Guest A', thumbnailUrl: null, status: 'live', displayName: 'Guest', avatarUrl: null, channelHandle: null,
      hosts: [{ streamId: 'someone-else', displayName: 'Beni' }] };
    let guests: unknown[] = [guestA];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true,
      json: async () => ({ items: url.includes('live-guests') ? guests : [] }) })));
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    await act(async () => { await poll.run!(new AbortController().signal); });
    await act(async () => pickerProps.onChange([hostItem, { kind: 'stream', candidateId: 'broadcast-A' }]));
    const guestTile = container.querySelector('iframe[src*="A-video"]')!.closest('.ts-mv-tile');
    expect(guestTile).not.toBeNull();
    guests = [{ ...guestA, streamId: 'broadcast-B', platformVideoId: 'B-video', title: 'Guest B' }];
    await act(async () => { await poll.run!(new AbortController().signal); });
    // Same tile (key, player, audio), new broadcast; the picker offers one row for it.
    expect(container.querySelector('iframe[src*="B-video"]')!.closest('.ts-mv-tile')).toBe(guestTile);
    const rows = pickerProps.candidates.filter(c => c.guestOf);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.title).toBe('Guest B');
  });

  it("keeps a guest this host advanced when the host ends, despite an older cached discovery", async () => {
    const own = { streamId: 'broadcast-B', externalStreamerId: 'person', platform: 'youtube' as const, platformVideoId: 'B-video',
      title: 'Guest B', thumbnailUrl: null, status: 'live' as const, displayName: 'Guest', avatarUrl: null, channelHandle: null };
    const cachedA = { ...own, streamId: 'broadcast-A', platformVideoId: 'A-video', title: 'Guest A',
      hosts: [{ streamId: 'someone-else', displayName: 'Beni' }] };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true,
      json: async () => ({ items: url.includes('live-guests') ? [cachedA] : [] }) })));
    const renderWith = (externals: typeof own[]) => act(async () => root.render(
      <I18nProvider locale="en"><PlayerSurface primary={primary} externalCandidates={externals} /></I18nProvider>,
    ));
    await renderWith([own]);
    await emit(MV_TOGGLE_EVENT);
    await act(async () => { await poll.run!(new AbortController().signal); });
    await act(async () => pickerProps.onChange([hostItem, { kind: 'stream', candidateId: 'broadcast-B' }]));
    const guestTile = container.querySelector('iframe[src*="B-video"]')!.closest('.ts-mv-tile');
    await emit(MV_TOGGLE_EVENT); // close the picker: no further discovery requests
    await renderWith([]); // this host ended; its guest list is cleared
    expect(container.querySelector('iframe[src*="B-video"]')?.closest('.ts-mv-tile')).toBe(guestTile);
    expect(container.querySelector('iframe[src*="A-video"]')).toBeNull();
  });

  it('keeps a discovered guest this host moved to a newer broadcast when the host ends', async () => {
    const own = { streamId: 'broadcast-B', externalStreamerId: 'person', platform: 'youtube' as const, platformVideoId: 'B-video',
      title: 'Guest B', thumbnailUrl: null, status: 'live' as const, displayName: 'Guest', avatarUrl: null, channelHandle: null };
    const cachedA = { ...own, streamId: 'broadcast-A', platformVideoId: 'A-video', title: 'Guest A',
      hosts: [{ streamId: 'someone-else', displayName: 'Beni' }] };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true,
      json: async () => ({ items: url.includes('live-guests') ? [cachedA] : [] }) })));
    const renderWith = (externals: typeof own[]) => act(async () => root.render(
      <I18nProvider locale="en"><PlayerSurface primary={primary} externalCandidates={externals} /></I18nProvider>,
    ));
    await renderWith([]);
    await emit(MV_TOGGLE_EVENT);
    await act(async () => { await poll.run!(new AbortController().signal); });
    // 1. Select discovery A (tile key "broadcast-A").
    await act(async () => pickerProps.onChange([hostItem, { kind: 'stream', candidateId: 'broadcast-A' }]));
    const guestTile = container.querySelector('iframe[src*="A-video"]')!.closest('.ts-mv-tile');
    // 2. This host's own data moves the guest to B; the tile keeps its key.
    await renderWith([own]);
    expect(container.querySelector('iframe[src*="B-video"]')!.closest('.ts-mv-tile')).toBe(guestTile);
    // 3. Close the picker, then this host ends and its guest list clears.
    await emit(MV_TOGGLE_EVENT);
    await renderWith([]);
    expect(container.querySelector('iframe[src*="B-video"]')?.closest('.ts-mv-tile')).toBe(guestTile);
    expect(container.querySelector('iframe[src*="A-video"]')).toBeNull();
  });

  it('preserves event-link activation with auto-entry enabled and offers late arrivals', async () => {
    writeUiPrefs({ autoEnterMultiView: true });
    await renderSuggestions(['guest'], [selection[0]!], false);
    const guestFrame = tile('guest').querySelector('iframe');
    expect(container.querySelector('.ts-watch-mv-suggest')).toBeNull();
    await renderSuggestions(['guest', 'other'], [selection[0]!], false);
    expect(container.querySelector('.ts-watch-mv-suggest__open')?.textContent).toBe('Add to multi-view');
    expect(container.querySelectorAll('iframe')).toHaveLength(2);
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-watch-mv-suggest__open')!.click());
    expect(tile('guest').querySelector('iframe')).toBe(guestFrame);
    expect(container.querySelectorAll('iframe')).toHaveLength(3);
  });

  it('does not prompt or auto-enter while an event selection is still resolving', async () => {
    writeUiPrefs({ autoEnterMultiView: true });
    await renderSuggestions(['other'], [{ kind: 'stream', candidateId: 'unresolved-event-guest' }], false);
    expect(container.querySelector('.ts-watch-mv-suggest')).toBeNull();
    expect(container.querySelectorAll('iframe')).toHaveLength(1);
  });

  it('offers late collaborators in active multiview and appends without resetting players or audio', async () => {
    await renderSuggestions(['guest']);
    expect(container.querySelector('.ts-watch-mv-suggest')).toBeNull();
    const hostFrame = tile('host').querySelector('iframe');
    const guestFrame = tile('guest').querySelector('iframe');
    const players = await readyPlayers();
    players.forEach((p) => { p.volume = 37; });
    await click('guest', '.ts-mv-tile__mute');
    refresh.current = { ended: false, snapshot: {
      streamId: 'host', status: 'live', isClassified: true, chips: [], external: [],
      live: candidates.map((candidate) => ({ kind: 'roster', streamId: candidate.id, channelDisplayName: candidate.channel.displayName, channelAvatarUrl: null, candidate })),
    } };
    await renderSuggestions(['guest']);
    expect(container.querySelector('.ts-watch-mv-suggest__open')?.textContent).toBe('Add to multi-view');
    expect(container.querySelectorAll('iframe')).toHaveLength(2);
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-watch-mv-suggest__open')!.click());
    expect(tile('host').querySelector('iframe')).toBe(hostFrame);
    expect(tile('guest').querySelector('iframe')).toBe(guestFrame);
    expectAudio(['host', 'guest']);
    players.forEach((p) => { expect(p.destroy).not.toHaveBeenCalled(); expect(p.volume).toBe(37); });
    expect(container.querySelector('.ts-watch-mv-suggest')).toBeNull();
  });

  it('dismisses only offered identities and allows a later arrival', async () => {
    await renderSuggestions(['guest', 'other']);
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-watch-mv-suggest__dismiss')!.click());
    await renderSuggestions(['other', 'guest']);
    expect(container.querySelector('.ts-watch-mv-suggest')).toBeNull();
    await renderSuggestions(['guest', 'other', 'new-arrival']);
    expect(container.querySelector('.ts-watch-mv-suggest')).not.toBeNull();
    expect(container.querySelector('.ts-watch-mv-suggest__body')?.textContent).toContain('1 live POV');
  });

  it('offers later arrivals after automatic entry without automatically adding them', async () => {
    writeUiPrefs({ autoEnterMultiView: true });
    await renderSuggestions(['guest'], []);
    expect(tile('guest')).not.toBeNull();
    await renderSuggestions(['guest', 'other'], []);
    expect(container.querySelector('.ts-watch-mv-suggest__open')?.textContent).toBe('Add to multi-view');
    expect(container.querySelectorAll('iframe')).toHaveLength(2);
  });

  it('honors disabled suggestions and suppresses ended-host notifications', async () => {
    writeUiPrefs({ showMultiViewSuggestion: false });
    await renderSuggestions(['guest', 'other']);
    expect(container.querySelector('.ts-watch-mv-suggest')).toBeNull();
  });

  it('suppresses late suggestions when the host ends', async () => {
    await renderSuggestions(['guest', 'other']);
    expect(container.querySelector('.ts-watch-mv-suggest')).not.toBeNull();
    refresh.current = { ended: true, snapshot: null };
    await renderSuggestions(['guest', 'other']);
    expect(container.querySelector('.ts-watch-mv-suggest')).toBeNull();
    expect(container.querySelectorAll('iframe')).toHaveLength(2);
  });

  it('does not append duplicates, cross-route suggestions, or tiles beyond the limit', async () => {
    await renderSuggestions(['guest', 'other', 'new-arrival']);
    await emit(MV_ACTIVATE_EVENT, { mode: 'append', primaryStreamId: 'another-host', items: [selection[1]!] });
    expect(container.querySelectorAll('iframe')).toHaveLength(2);
    await emit(MV_ACTIVATE_EVENT, { mode: 'append', primaryStreamId: 'host', items: [selection[0]!, selection[1]!, selection[1]!] });
    expect(container.querySelectorAll('iframe')).toHaveLength(3);
    await emit(MV_ACTIVATE_EVENT, { mode: 'append', primaryStreamId: 'host', items: Array.from({length:20}, (_,i)=>({kind:'chat',candidateId:`missing-${i}`})) });
    await renderSuggestions(['guest', 'other', 'new-arrival']);
    expect(container.querySelector('.ts-watch-mv-suggest')).toBeNull();
  });

  it('keeps selected players and event candidates when refreshed suggestions disappear', async () => {
    const props = {primary, extraCandidates:candidates, eventExtraCandidates:[candidates[1]!], initialActivation:[selection[0]!]};
    await act(async()=>root.render(<I18nProvider locale="en"><PlayerSurface {...props}/></I18nProvider>));
    const host=tile('host').querySelector('iframe');
    const guest=tile('guest').querySelector('iframe');
    const players=await readyPlayers();
    refresh.current={ended:false,snapshot:{streamId:'host',status:'live',isClassified:true,chips:[],live:[],external:[]}};
    await act(async()=>root.render(<I18nProvider locale="en"><PlayerSurface {...props}/></I18nProvider>));
    expect(tile('host').querySelector('iframe')).toBe(host);
    expect(tile('guest').querySelector('iframe')).toBe(guest);
    expect(players.every(p=>p.destroy.mock.calls.length===0)).toBe(true);
    await emit(MV_TOGGLE_EVENT);
    expect(pickerProps.candidates.some(c=>c.id==='other')).toBe(true);
  });

  it('retires unselected confirmed candidates but keeps inference until classified', async () => {
    const props={primary,extraCandidates:candidates,inferredExtraCandidates:[candidates[1]!]};
    await act(async()=>root.render(<I18nProvider locale="en"><PlayerSurface {...props}/></I18nProvider>));
    refresh.current={ended:false,snapshot:{streamId:'host',status:'live',isClassified:false,chips:[],live:[],external:[]}};
    await act(async()=>root.render(<I18nProvider locale="en"><PlayerSurface {...props}/></I18nProvider>));
    await emit(MV_TOGGLE_EVENT);
    expect(pickerProps.candidates.some(c=>c.id==='guest')).toBe(false);
    expect(pickerProps.candidates.some(c=>c.id==='other')).toBe(true);
    refresh.current={ended:false,snapshot:{...refresh.current.snapshot!,isClassified:true}};
    await act(async()=>root.render(<I18nProvider locale="en"><PlayerSurface {...props}/></I18nProvider>));
    expect(pickerProps.candidates.some(c=>c.id==='other')).toBe(false);
  });

  it('retains selected rank-24 video/chat and player identity when discovery omits it', async () => {
    const items = Array.from({ length: 23 }, (_, index) => ({ ...candidates[1]!, id: `rank-${index}` }));
    const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ items: [...items, candidates[0]!] }) });
    vi.stubGlobal('fetch', fetcher);
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    await act(async () => { await poll.run!(new AbortController().signal); });
    await act(async () => pickerProps.onChange([hostItem, { kind: 'stream', candidateId: 'guest' }, { kind: 'chat', candidateId: 'guest' }]));
    const iframe = tile('guest').querySelector('iframe');
    const players = await readyPlayers();
    players.forEach((player) => { player.volume = 37; });
    await click('guest', '.ts-mv-tile__mute');
    const chat = container.querySelector('iframe[src*="live_chat"]');
    expect(chat).not.toBeNull();
    for (const snapshot of [items, [], items]) {
      fetcher.mockResolvedValue({ ok: true, json: async () => ({ items: snapshot }) });
      await act(async () => { await poll.run!(new AbortController().signal); });
      expect(tile('guest').querySelector('iframe')).toBe(iframe);
      expect(tile('guest').querySelector('.ts-mv-tile__mute')!.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('iframe[src*="live_chat"]')).toBe(chat);
      expect(pickerProps.tiles.some((item) => item.candidateId === 'guest')).toBe(true);
    }
    expect(MockYouTubePlayer.instances).toEqual(players);
    players.forEach((player) => expect(player.volume).toBe(37));
    await click('guest', '.ts-mv-tile__close');
    expect(iframe!.isConnected).toBe(false);
    await act(async () => pickerProps.onChange([hostItem]));
    expect(chat!.isConnected).toBe(false);
    expect(pickerProps.candidates.some((candidate) => candidate.id === 'guest')).toBe(false);
  });

  it.each(['banner', 'deep-link', 'picker', 'saved'] as const)('%s activation enables only the original primary', async (entry) => {
    if (entry === 'saved') writeLayout('host', { selectedItems: selection, order: ['stream:guest', PRIMARY_TILE_KEY, 'stream:other'] });
    await render(entry === 'deep-link' ? selection : undefined);
    if (entry === 'banner') await emit(MV_ACTIVATE_EVENT, { items: selection });
    if (entry === 'picker' || entry === 'saved') {
      await emit(MV_TOGGLE_EVENT);
      if (entry === 'picker') await act(async () => pickerProps.onChange([hostItem, ...selection]));
      else await act(async () => container.querySelector<HTMLButtonElement>('button.ts-mvp__clear')!.click());
    }
    expectAudio(['host']);
    const players = await readyPlayers();
    expect(players).toHaveLength(3);
    expect(players.filter((p) => !p.muted).map((p) => p.iframe.src)).toEqual([expect.stringContaining('/host-video?')]);
  });

  it.each([{ audible: ['host'] }, { audible: ['guest'] }, { audible: ['host', 'guest'] }, { audible: [] }])('promotion preserves custom audio $audible and player volume', async ({ audible }) => {
    await render(selection);
    const players = await readyPlayers();
    players.forEach((p, i) => { p.volume = 25 + i * 20; });
    if (!audible.includes('host')) await click('host', '.ts-mv-tile__mute');
    if (audible.includes('guest')) await click('guest', '.ts-mv-tile__mute');
    await click('guest', '.ts-mv-tile__focus');
    expect(tile('guest').classList.contains('is-hero')).toBe(true);
    expectAudio(audible);
    await click('host', '.ts-mv-tile__focus');
    expectAudio(audible);
    expect(MockYouTubePlayer.instances).toEqual(players);
    players.forEach((p, i) => {
      expect(p.iframe.isConnected).toBe(true);
      expect(p.destroy).not.toHaveBeenCalled();
      expect(p.volume).toBe(25 + i * 20);
    });
  });

  it('leaves native player audio choices untouched on promotion', async () => {
    await render(selection);
    const players = await readyPlayers();
    // Native iframe controls do not report mute changes through the app bar.
    // A layout operation must not send fresh mute commands over those choices.
    players.forEach((p) => { p.muted = !p.muted; });
    const nativeMute = players.map((p) => p.muted);
    await click('guest', '.ts-mv-tile__focus');
    expect(players.map((p) => p.muted)).toEqual(nativeMute);
  });

  it('removing the hero does not change surviving audio choices', async () => {
    await render(selection);
    await click('guest', '.ts-mv-tile__mute');
    await click('guest', '.ts-mv-tile__focus');
    await click('guest', '.ts-mv-tile__close');
    expect(tile('host').querySelector('.ts-mv-tile__mute')!.getAttribute('aria-pressed')).toBe('true');
    expect(tile('other').querySelector('.ts-mv-tile__mute')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('drag splits and picker promotion preserve stream audio, including a chat hero', async () => {
    await render(selection);
    await act(async () => {
      const drop = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(drop, 'dataTransfer', { value: { getData: () => PRIMARY_TILE_KEY } });
      tile('guest').dispatchEvent(drop);
    });
    expect(tile('host').classList.contains('is-hero')).toBe(true);
    expectAudio(['host']);
    await emit(MV_TOGGLE_EVENT);
    await act(async () => pickerProps.onChange([selection[1]!, hostItem, selection[0]!]));
    expect(tile('other').classList.contains('is-hero')).toBe(true);
    expectAudio(['host']);
    await act(async () => pickerProps.onChange([{ kind: 'chat', candidateId: 'guest' }, hostItem, ...selection]));
    expect(container.querySelector('.ts-mv-tile--chat.is-hero')).not.toBeNull();
    expectAudio(['host']);
  });
  it('hands audio to each new main window once the viewer opts in, without remounting players', async () => {
    await render(selection);
    const players = await readyPlayers();
    players.forEach((p) => { p.volume = 42; });
    // Opting in on the settings page applies to the next change of main.
    writeUiPrefs({ multiViewAudioFollowsMain: true });
    await click('guest', '.ts-mv-tile__focus');
    expect(tile('guest').classList.contains('is-hero')).toBe(true);
    expectAudio(['guest']);
    expect(players.filter((p) => !p.muted).map((p) => p.iframe.src)).toEqual([expect.stringContaining('/guest-video?')]);
    await click('host', '.ts-mv-tile__focus');
    expectAudio(['host']);
    expect(MockYouTubePlayer.instances).toEqual(players);
    players.forEach((p) => {
      expect(p.destroy).not.toHaveBeenCalled();
      expect(p.volume).toBe(42);
    });
  });

  it('follows picker promotion when audio follows main, but a chat main keeps the current audio', async () => {
    writeUiPrefs({ multiViewAudioFollowsMain: true });
    await render(selection);
    await emit(MV_TOGGLE_EVENT);
    await act(async () => pickerProps.onChange([selection[1]!, hostItem, selection[0]!]));
    expect(tile('other').classList.contains('is-hero')).toBe(true);
    expectAudio(['other']);
    await act(async () => pickerProps.onChange([{ kind: 'chat', candidateId: 'guest' }, hostItem, ...selection]));
    expect(container.querySelector('.ts-mv-tile--chat.is-hero')).not.toBeNull();
    expectAudio(['other']);
  });

  it('keeps a manual unmute until the main window changes again when audio follows main', async () => {
    writeUiPrefs({ multiViewAudioFollowsMain: true });
    await render(selection);
    await click('other', '.ts-mv-tile__mute');
    expectAudio(['host', 'other']);
    await click('guest', '.ts-mv-tile__focus');
    expectAudio(['guest']);
  });

  it('hands audio to the next main window when the audible main is removed', async () => {
    writeUiPrefs({ multiViewAudioFollowsMain: true });
    await render(selection);
    await click('other', '.ts-mv-tile__focus');
    expectAudio(['other']);
    await click('other', '.ts-mv-tile__close');
    // The promotion swapped slots, so the old second slot now leads.
    expect(tile('guest').classList.contains('is-hero')).toBe(true);
    expect(tile('guest').querySelector('.ts-mv-tile__mute')!.getAttribute('aria-pressed')).toBe('true');
    expect(tile('host').querySelector('.ts-mv-tile__mute')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('starts a restored layout with its saved main window audible when audio follows main', async () => {
    writeUiPrefs({ multiViewAudioFollowsMain: true });
    writeLayout('host', { selectedItems: selection, order: ['stream:guest', PRIMARY_TILE_KEY, 'stream:other'] });
    await render();
    await emit(MV_TOGGLE_EVENT);
    await act(async () => container.querySelector<HTMLButtonElement>('button.ts-mvp__clear')!.click());
    expect(tile('guest').classList.contains('is-hero')).toBe(true);
    expectAudio(['guest']);
  });

  it('overrides native mute changes on every tile when audio follows a new main window', async () => {
    writeUiPrefs({ multiViewAudioFollowsMain: true });
    await render(selection);
    const players = await readyPlayers();
    const player = (id: string) => players.find((p) => p.iframe.src.includes(`/embed/${id}-video?`))!;
    // Unmuted through the embed's own control: the surface never hears of it.
    player('other').muted = false;
    await click('guest', '.ts-mv-tile__focus');
    expectAudio(['guest']);
    expect(players.map((p) => [p.iframe.src.match(/embed\/(\w+)-video/)![1], p.muted])).toEqual([
      ['host', true], ['guest', false], ['other', true],
    ]);
    expect(MockYouTubePlayer.instances).toEqual(players);
  });

  it.each(['before the new embed loads', 'after it loads, before it is ready'] as const)(
    'a handoff during live recovery overrides the native mute captured for the rebuild (%s)', async (timing) => {
      writeUiPrefs({ multiViewAudioFollowsMain: true });
      await render(selection);
      const players = await readyPlayers();
      const other = players.find((p) => p.iframe.src.includes('/embed/other-video?'))!;
      // Unmuted natively, then the tile's live rejoin rebuilds its embed and
      // carries that native state over to the replacement player.
      other.muted = false;
      other.state = 1;
      await act(async () => other.options.events!.onStateChange!({ target: other as unknown as YouTubeIframePlayer, data: 1 }));
      other.state = 0;
      await act(async () => other.options.events!.onStateChange!({ target: other as unknown as YouTubeIframePlayer, data: 0 }));
      expect(other.iframe.isConnected).toBe(false);
      const frame = () => container.querySelector<HTMLIFrameElement>('iframe[src*="/embed/other-video?"]')!;
      const loadFrame = () => act(async () => { frame().dispatchEvent(new Event('load')); });
      if (timing === 'after it loads, before it is ready') await loadFrame();
      await click('guest', '.ts-mv-tile__focus');
      if (timing === 'before the new embed loads') await loadFrame();
      const replacement = MockYouTubePlayer.instances.find((p) => p.iframe === frame())!;
      await act(async () => { replacement.ready(); });
      expectAudio(['guest']);
      expect(replacement.muted).toBe(true);
    });

  describe('reopen my last layout (settings)', () => {
    const savedOrder = ['stream:other', PRIMARY_TILE_KEY, 'stream:guest'];
    const age = (ms: number) => {
      const raw = JSON.parse(localStorage.getItem('multi-view:layout:host')!);
      if (ms < 0) delete raw.savedAt;
      else raw.savedAt = Date.now() - ms;
      localStorage.setItem('multi-view:layout:host', JSON.stringify(raw));
    };

    it('reopens a layout saved within 12 hours on arrival, with only the original primary audible', async () => {
      writeUiPrefs({ multiViewRestoreLayout: true });
      writeLayout('host', { selectedItems: selection, order: savedOrder });
      age(11 * 3600_000);
      await render();
      expect(container.querySelectorAll('iframe')).toHaveLength(3);
      expect(tile('other').classList.contains('is-hero')).toBe(true);
      expectAudio(['host']);
    });

    it.each([['older than 12 hours', 12 * 3600_000 + 1000], ['saved before timestamps existed', -1]])(
      'leaves a layout %s for the manual restore button', async (_label, ms) => {
        writeUiPrefs({ multiViewRestoreLayout: true });
        writeLayout('host', { selectedItems: selection, order: savedOrder });
        age(ms);
        await render();
        expect(container.querySelectorAll('iframe')).toHaveLength(1);
        await emit(MV_TOGGLE_EVENT);
        expect(container.querySelector('button.ts-mvp__clear')).not.toBeNull();
      });

    it('does not reopen anything while the setting is off', async () => {
      writeLayout('host', { selectedItems: selection, order: savedOrder });
      await render();
      expect(container.querySelectorAll('iframe')).toHaveLength(1);
    });

    it('lets a ?mv= deep link win over the saved layout', async () => {
      writeUiPrefs({ multiViewRestoreLayout: true });
      writeLayout('host', { selectedItems: [selection[1]!] });
      await render([selection[0]!]);
      expect(container.querySelectorAll('iframe')).toHaveLength(2);
      expect(tile('guest')).not.toBeNull();
      expect(container.querySelector('iframe[src*="/embed/other-video?"]')).toBeNull();
    });

    it('takes priority over automatic entry, which would replace it', async () => {
      writeUiPrefs({ multiViewRestoreLayout: true, autoEnterMultiView: true });
      writeLayout('host', { selectedItems: [selection[1]!] });
      await renderSuggestions(['guest'], []);
      expect(container.querySelectorAll('iframe')).toHaveLength(2);
      expect(tile('other')).not.toBeNull();
      expect(container.querySelector('iframe[src*="/embed/guest-video?"]')).toBeNull();
    });

    it('reopens once per visit: leaving multi-view does not bring it back', async () => {
      writeUiPrefs({ multiViewRestoreLayout: true });
      writeLayout('host', { selectedItems: selection, order: savedOrder });
      await render();
      expect(container.querySelectorAll('iframe')).toHaveLength(3);
      await emit(MV_EXIT_EVENT);
      expect(container.querySelectorAll('iframe')).toHaveLength(1);
      await render();
      expect(container.querySelectorAll('iframe')).toHaveLength(1);
    });
  });

  async function submitLink(text: string) {
    const input = container.querySelector<HTMLInputElement>('.ts-mvp__link input')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-mvp__linkadd')!.click());
    return container.querySelector<HTMLElement>('.ts-mvp__linkmsg')!;
  }
  const linkPlayer = (id = 'dQw4w9WgXcQ') => MockYouTubePlayer.instances.find((p) => p.iframe.src.includes(`/embed/${id}?`))!;
  async function stateChange(player: MockYouTubePlayer, data: number) {
    player.state = data;
    await act(async () => player.options.events!.onStateChange!({ target: player as unknown as YouTubeIframePlayer, data }));
  }

  it('adds a pasted link as a tile, labels it from the embed without remounting, and does not poll for it', async () => {
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    const message = container.querySelector<HTMLElement>('.ts-mvp__linkmsg')!;
    // The live region exists (empty) before anything is announced.
    expect(message.getAttribute('role')).toBe('status');
    expect(message.textContent).toBe('');
    expect(await submitLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30')).toBe(message);
    expect(message.textContent).toBe('Added to multi-view.');
    expect(message.classList.contains('ts-sr-only')).toBe(true);
    expect(container.querySelector<HTMLInputElement>('.ts-mvp__link input')!.value).toBe('');
    const iframe = container.querySelector('iframe[src*="/embed/dQw4w9WgXcQ?"]')!;
    const link = iframe.closest('.ts-mv-tile')!;
    expect(pickerProps.candidates.find((c) => c.id === 'link-yt-dQw4w9WgXcQ')).toMatchObject({ isLink: true, isExternal: false });
    await act(async () => pickerProps.onClose());
    // Only link tiles are open, and they need nothing from /api/streams/live.
    expect(poll.enabled).toBe(false);
    MockYouTubePlayer.videoDataFor = (src) => src.includes('dQw4w9WgXcQ') ? { title: 'Song', author: 'Sora' } : undefined;
    await readyPlayers();
    const player = linkPlayer();
    expect(link.querySelector('.ts-mv-tile__name')!.textContent).toBe('Sora');
    // Labels arriving must not rebuild the embed or its player.
    expect(link.querySelector('iframe')).toBe(iframe);
    expect(linkPlayer()).toBe(player);
    expect(player.destroy).not.toHaveBeenCalled();
    expect(readLayout('host').selectedItems).toEqual([{ kind: 'stream', candidateId: 'link-yt-dQw4w9WgXcQ' }]);
    // A stored link rebuilds from its ID alone after the route remounts.
    await act(async () => root.unmount());
    root = createRoot(container);
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-mvp__clear')!.click());
    expect(container.querySelector('iframe[src*="/embed/dQw4w9WgXcQ?"]')).not.toBeNull();
  });

  it.each([
    { isLive: false, reloads: false },
    { isLive: true, reloads: true },
  ])('a pasted video reporting isLive=$isLive reloads on ENDED: $reloads', async ({ isLive, reloads }) => {
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    await submitLink('https://youtu.be/dQw4w9WgXcQ');
    MockYouTubePlayer.videoDataFor = () => ({ title: 'Archive', author: 'Sora', isLive });
    await readyPlayers();
    const player = linkPlayer();
    await stateChange(player, 1);
    await stateChange(player, 0);
    expect(player.iframe.isConnected).toBe(!reloads);
  });

  it('reads liveness when the embed is already playing as the API attaches', async () => {
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    await submitLink('https://youtu.be/dQw4w9WgXcQ');
    MockYouTubePlayer.videoDataFor = () => ({ title: 'Archive', author: 'Sora', isLive: false });
    for (const iframe of container.querySelectorAll('iframe')) {
      await act(async () => { iframe.dispatchEvent(new Event('load')); });
    }
    const player = linkPlayer();
    // Autoplay began before onReady; YouTube sends no later PLAYING change.
    player.state = 1;
    await act(async () => { player.ready(); });
    await stateChange(player, 0);
    expect(player.iframe.isConnected).toBe(true);
  });

  it('keeps retrying for liveness that arrives after the label', async () => {
    vi.useFakeTimers();
    try {
      await render(undefined, []);
      await emit(MV_TOGGLE_EVENT);
      await submitLink('https://youtu.be/dQw4w9WgXcQ');
      let data: { title: string; author: string; isLive?: boolean } = { title: 'Archive', author: 'Sora' };
      MockYouTubePlayer.videoDataFor = () => data;
      for (const iframe of container.querySelectorAll('iframe')) {
        await act(async () => { iframe.dispatchEvent(new Event('load')); });
      }
      const player = linkPlayer();
      player.state = 1;
      await act(async () => { player.ready(); });
      // Label first, liveness later: the first report must not end the search.
      data = { ...data, isLive: false };
      await act(async () => { vi.advanceTimersByTime(1_000); });
      await stateChange(player, 0);
      expect(player.iframe.isConnected).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps live recovery for a waiting room that later goes live', async () => {
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    await submitLink('https://youtu.be/dQw4w9WgXcQ');
    let isLive = false;
    MockYouTubePlayer.videoDataFor = () => ({ title: 'Soon', author: 'Sora', isLive });
    await readyPlayers();
    const player = linkPlayer();
    // A waiting room reports isLive=false while not playing; that is ignored.
    await stateChange(player, 5);
    isLive = true;
    await stateChange(player, 1);
    await stateChange(player, 0);
    expect(player.iframe.isConnected).toBe(false);
  });

  it('cancels the label retries when the tile is removed', async () => {
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    await submitLink('https://youtu.be/dQw4w9WgXcQ');
    for (const iframe of container.querySelectorAll('iframe')) {
      await act(async () => { iframe.dispatchEvent(new Event('load')); });
    }
    const player = linkPlayer();
    // Capture exactly the retry timers onReady schedules, not unrelated ones.
    const scheduled = vi.spyOn(window, 'setTimeout');
    await act(async () => { player.ready(); });
    const retries = scheduled.mock.calls.flatMap(([, delay], i) =>
      [1_000, 3_000, 8_000].includes(delay as number) ? [scheduled.mock.results[i]!.value] : []);
    scheduled.mockRestore();
    expect(retries).toHaveLength(3);
    const cleared = vi.spyOn(window, 'clearTimeout');
    try {
      await act(async () => player.iframe.closest('.ts-mv-tile')!.querySelector<HTMLButtonElement>('.ts-mv-tile__close')!.click());
      for (const timer of retries) expect(cleared).toHaveBeenCalledWith(timer);
    } finally {
      cleared.mockRestore();
    }
  });

  it('treats a Twitch archive primary as its VOD, not as its live channel', async () => {
    await act(async () => root.render(
      <I18nProvider locale="en">
        <PlayerSurface primary={{
          ...primary, platform: 'twitch', videoId: '2268512345', channelHandle: 'shibuyahal', status: 'ended',
        }} />
      </I18nProvider>,
    ));
    await emit(MV_TOGGLE_EVENT);
    expect((await submitLink('https://www.twitch.tv/videos/2268512345')).textContent)
      .toBe('That’s the stream you’re already watching.');
    // The channel's live stream is a different source from the archive.
    expect((await submitLink('https://www.twitch.tv/shibuyahal')).textContent).toBe('Added to multi-view.');
    expect(readLayout('host').selectedItems).toEqual([{ kind: 'stream', candidateId: 'link-tw-shibuyahal' }]);
  });

  it("requests other members' guests only while the picker is open and tags them", async () => {
    const guest = {
      streamId: 'ext-1', platform: 'youtube', platformVideoId: 'extvid', title: 'guest live', thumbnailUrl: null,
      status: 'live', displayName: 'Guest One', avatarUrl: null, channelHandle: null,
      hosts: [{ streamId: 'someone-else', displayName: 'Beni' }],
    };
    const fetcher = vi.fn(async (url: string) => ({ ok: true,
      json: async () => ({ items: url.includes('live-guests') ? [guest] : [candidates[0]!] }) }));
    vi.stubGlobal('fetch', fetcher);
    await render(undefined, []);
    const guestCalls = () => fetcher.mock.calls.filter(([url]) => String(url).includes('live-guests')).length;
    await emit(MV_TOGGLE_EVENT);
    await act(async () => { await poll.run!(new AbortController().signal); });
    await act(async () => { await Promise.resolve(); });
    expect(guestCalls()).toBe(1);
    const row = pickerProps.candidates.find(c => c.id === 'ext-1');
    expect(row?.guestOf).toEqual(['Beni']);
    await emit(MV_TOGGLE_EVENT);
    await act(async () => { await poll.run?.(new AbortController().signal); });
    expect(guestCalls()).toBe(1);
  });

  it('keeps a slow guest request inside the poll cycle so cycles cannot overlap', async () => {
    let releaseGuests!: (value: unknown) => void;
    const fetcher = vi.fn((url: string) => url.includes('live-guests')
      ? new Promise((resolve) => { releaseGuests = resolve; })
      : Promise.resolve({ ok: true, json: async () => ({ items: [candidates[0]!] }) }));
    vi.stubGlobal('fetch', fetcher);
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    let settled = false;
    const cycle = poll.run!(new AbortController().signal).then(() => { settled = true; });
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    // The roster answered, but the cycle (and the no-overlap guard) holds for the guests.
    expect(pickerProps.candidates.some(c => c.id === candidates[0]!.id)).toBe(true);
    expect(settled).toBe(false);
    await act(async () => {
      releaseGuests({ ok: true, json: async () => ({ items: [] }) });
      await cycle;
    });
    expect(settled).toBe(true);
  });

  it('brings the board controls into the board while the board is fullscreen', async () => {
    const slot = document.createElement('div');
    slot.id = 'watch-toolbar-slot';
    document.body.appendChild(slot);
    try {
      await render(selection);
      expect(container.querySelector('.ts-mv-layout-toolbar')).toBeNull();
      const surface = container.querySelector('.ts-mv-surface')!;
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => surface });
      await act(async () => document.dispatchEvent(new Event('fullscreenchange')));
      expect(container.querySelector('.ts-mv-layout-toolbar')).not.toBeNull();
      expect(slot.querySelector('.ts-mv-header-controls')).toBeNull();
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => null });
      await act(async () => document.dispatchEvent(new Event('fullscreenchange')));
      expect(container.querySelector('.ts-mv-layout-toolbar')).toBeNull();
      expect(slot.querySelector('.ts-mv-header-controls')).not.toBeNull();
    } finally {
      slot.remove();
      Reflect.deleteProperty(document, 'fullscreenElement');
    }
  });

  it('adds a live channel whose broadcast ID equals the archive primary VOD ID', async () => {
    const other: LiveCandidate = {
      id: 'other-live', platform: 'twitch', platformVideoId: '2268512345', title: 'live', thumbnailUrl: null,
      concurrentViewers: 5, channel: { id: 'other', slug: 'other', displayName: 'Other', avatarUrl: null, platformHandle: 'other_channel' },
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ items: [other] }) }));
    await act(async () => root.render(
      <I18nProvider locale="en">
        <PlayerSurface primary={{
          ...primary, platform: 'twitch', videoId: '2268512345', channelHandle: 'shibuyahal', status: 'ended',
        }} />
      </I18nProvider>,
    ));
    await emit(MV_TOGGLE_EVENT);
    await act(async () => { await poll.run!(new AbortController().signal); });
    // Same digits, different namespaces: a VOD and a live broadcast.
    expect((await submitLink('https://www.twitch.tv/other_channel')).textContent).toBe('Added to multi-view.');
    expect(readLayout('host').selectedItems).toEqual([{ kind: 'stream', candidateId: 'other-live' }]);
  });

  it('treats a live Twitch primary as its channel', async () => {
    await act(async () => root.render(
      <I18nProvider locale="en">
        <PlayerSurface primary={{
          ...primary, platform: 'twitch', videoId: '318093847', channelHandle: 'ShibuyaHal', status: 'live',
        }} />
      </I18nProvider>,
    ));
    await emit(MV_TOGGLE_EVENT);
    expect((await submitLink('twitch.tv/shibuyahal')).textContent).toBe('That’s the stream you’re already watching.');
    // A VOD whose digits equal the live broadcast ID is still its own source.
    expect((await submitLink('twitch.tv/videos/318093847')).textContent).toBe('Added to multi-view.');
  });

  it('resolves links to listed streams and explains links it cannot add', async () => {
    await render(undefined, candidates);
    await emit(MV_TOGGLE_EVENT);
    expect((await submitLink('https://youtu.be/guest-video')).textContent).toBe('Added to multi-view.');
    expect(pickerProps.tiles).toEqual([hostItem, { kind: 'stream', candidateId: 'guest' }]);
    expect(tile('guest')).not.toBeNull();
    expect((await submitLink('youtube.com/live/guest-video')).textContent).toBe('That stream is already on screen.');
    expect((await submitLink('https://www.youtube.com/@guest')).textContent)
      .toBe('That’s a channel page — open their live stream and paste its link.');
    const message = await submitLink('https://example.com/nothing');
    expect(message.textContent).toBe('Paste a YouTube video, or a Twitch channel or video link.');
    expect(message.classList.contains('ts-sr-only')).toBe(false);
    const input = container.querySelector('.ts-mvp__link input')!;
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe(message.id);
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(2);
  });

  it('keeps a pasted Twitch channel as one tile after the roster discovers it', async () => {
    const hal: LiveCandidate = {
      id: 'hal-roster', platform: 'twitch', platformVideoId: '318093847', title: 'APEX', thumbnailUrl: null,
      concurrentViewers: 900, channel: { id: 'hal', slug: 'hal', displayName: '渋谷ハル', avatarUrl: null, platformHandle: 'ShibuyaHal' },
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ items: [hal] }) }));
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    await submitLink('https://www.twitch.tv/shibuyahal');
    const linkTile = [...container.querySelectorAll('.ts-mv-tile')].find((t) => t.textContent?.includes('shibuyahal'))!;
    expect(linkTile).toBeDefined();
    // Discovery arrives after the paste, naming the channel by broadcast ID.
    await act(async () => { await poll.run!(new AbortController().signal); });
    expect(pickerProps.candidates.filter((c) => c.id === 'hal-roster' || c.id === 'link-tw-shibuyahal').map((c) => c.id))
      .toEqual(['link-tw-shibuyahal']);
    expect((await submitLink('twitch.tv/ShibuyaHal')).textContent).toBe('That stream is already on screen.');
    await act(async () => pickerProps.onChange([...pickerProps.tiles, { kind: 'stream', candidateId: 'hal-roster' }]));
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(2);
    expect(container.querySelector('.ts-mv-tile--secondary')).toBe(linkTile);
  });

  it('keeps an all-digit Twitch login and a VOD with the same digits apart', async () => {
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    expect((await submitLink('twitch.tv/2268512345')).textContent).toBe('Added to multi-view.');
    await submitLink('https://example.com/reset-message');
    expect((await submitLink('twitch.tv/videos/2268512345')).textContent).toBe('Added to multi-view.');
    expect(readLayout('host').selectedItems.map((item) => item.candidateId))
      .toEqual(['link-tw-2268512345', 'link-twv-2268512345']);
    expect(container.querySelectorAll('.ts-mv-tile')).toHaveLength(3);
  });

  it('drops malformed stored link IDs before they can hold the window budget', async () => {
    localStorage.setItem('multi-view:layout:host', JSON.stringify({
      selectedItems: [
        ...Array.from({ length: 8 }, (_, i) => ({ kind: 'stream', candidateId: `link-yt-bad${i}` })),
        { kind: 'stream', candidateId: 'link-yt-dQw4w9WgXcQ' },
      ],
    }));
    expect(readLayout('host').selectedItems).toEqual([{ kind: 'stream', candidateId: 'link-yt-dQw4w9WgXcQ' }]);
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    await act(async () => container.querySelector<HTMLButtonElement>('.ts-mvp__clear')!.click());
    expect(container.querySelector('iframe[src*="/embed/dQw4w9WgXcQ?"]')).not.toBeNull();
    expect((await submitLink('https://youtu.be/9bZkp7q19f0')).textContent).toBe('Added to multi-view.');
  });

  it('rejects the primary and a full board, and forgets a link once no tile uses it', async () => {
    const eight: LiveCandidate[] = Array.from({ length: 8 }, (_, i) => ({
      ...candidates[0]!, id: `c${i}`, platformVideoId: `c${i}-video`, channel: { ...candidates[0]!.channel, id: `c${i}` },
    }));
    await act(async () => root.render(
      <I18nProvider locale="en">
        <PlayerSurface primary={{ ...primary, videoId: 'hostVideo01' }} extraCandidates={eight} />
      </I18nProvider>,
    ));
    await emit(MV_TOGGLE_EVENT);
    expect((await submitLink('https://youtu.be/hostVideo01')).textContent).toBe('That’s the stream you’re already watching.');
    expect((await submitLink('https://youtu.be/dQw4w9WgXcQ')).textContent).toBe('Added to multi-view.');
    expect(pickerProps.candidates.some((c) => c.id === 'link-yt-dQw4w9WgXcQ')).toBe(true);
    await act(async () => pickerProps.onChange([hostItem]));
    expect(pickerProps.candidates.some((c) => c.id === 'link-yt-dQw4w9WgXcQ')).toBe(false);
    await act(async () => pickerProps.onChange([hostItem, ...eight.map((c) => ({ kind: 'stream' as const, candidateId: c.id }))]));
    expect((await submitLink('https://youtu.be/dQw4w9WgXcQ')).textContent).toBe('Full — remove one to add another');
  });

  it('keeps player shortcuts out of the form but lets Escape reach the picker', async () => {
    await render(undefined, []);
    await emit(MV_TOGGLE_EVENT);
    const reached: string[] = [];
    const listener = (e: KeyboardEvent) => reached.push(e.key);
    window.addEventListener('keydown', listener);
    try {
      const add = container.querySelector<HTMLButtonElement>('.ts-mvp__linkadd')!;
      for (const key of [' ', 'k', 'm', 'f', 'ArrowLeft', 'Escape']) {
        await act(async () => { add.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
      }
      expect(reached).toEqual(['Escape']);
    } finally {
      window.removeEventListener('keydown', listener);
    }
  });

  it('keeps reset controls out of the toolbar until the layout changes', async () => {
    await render(selection);
    const labels = () => [...container.querySelectorAll('.ts-mv-layout-toolbar button')].map((b) => b.textContent);
    expect(labels()).not.toContain('Reset layout');
    expect(labels()).not.toContain('Reset sizes');
    const divider = container.querySelector('[aria-label="Resize columns"], [aria-label="Resize rows"]')!;
    await act(async () => divider.dispatchEvent(new KeyboardEvent('keydown', { key: divider.getAttribute('aria-orientation') === 'vertical' ? 'ArrowRight' : 'ArrowDown', bubbles: true, cancelable: true })));
    expect(labels()).toContain('Reset sizes');
    expect(labels()).not.toContain('Reset layout');
    await act(async () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Reset sizes')!.click());
    expect(labels()).not.toContain('Reset sizes');
    await splitMain('bottom');
    expect(labels()).toContain('Reset layout');
  });

  it('activates #mv= hash muted without sending cache: no-store to /api/streams/live', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ items: [] }) });
    vi.stubGlobal('fetch', fetchMock);
    window.location.hash = '#mv=y:VQvbdJB8aD8';
    try {
      await render(undefined, []);
      await act(async () => { await Promise.resolve(); });
      const liveCall = fetchMock.mock.calls.find(([url]) => url === '/api/streams/live');
      expect(liveCall).toBeDefined();
      expect((liveCall?.[1] as RequestInit | undefined)?.cache).not.toBe('no-store');
      expect(container.querySelector('.ts-mv-surface.is-active')?.getAttribute('data-tiles')).toBe('2');
      const muteButtons = [...container.querySelectorAll<HTMLButtonElement>('.ts-mv-tile__mute')];
      expect(muteButtons).toHaveLength(2);
      // aria-pressed represents audible state; both tiles boot muted on #mv= links.
      expect(muteButtons.every((b) => b.getAttribute('aria-pressed') === 'false')).toBe(true);
      // A board made only of pasted links never starts the roster poll.
      expect(poll.enabled).toBe(false);
    } finally {
      window.location.hash = '';
    }
  });

  /**
   * Failure modes for `#mv=` shared boards (PR #1672 review round 1):
   * 1. A board the viewer edited is saved; opening a different fragment must
   *    show the shared board without writing it over that saved layout.
   * 2. An edit made while the fragment's lookup is in flight is the newer
   *    choice; the late lookup must not replace it.
   * 3. A lookup cancelled by leaving desktop has not applied anything, so
   *    returning to desktop must retry it rather than treat it as applied.
   * 4. A fragment tile the lookup recognises as a roster stream becomes that
   *    roster tile and uses the same poll as a tile picked by hand.
   */
  const MV_LINK_IFRAME = 'iframe[src*="/embed/VQvbdJB8aD8?"]';
  const okEmpty = () => Promise.resolve({ ok: true, json: async () => ({ items: [] }) });
  async function settle() {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { await Promise.resolve(); });
  }
  function liveCalls(fetchMock: ReturnType<typeof vi.fn>) {
    return fetchMock.mock.calls.filter(([url]) => url === '/api/streams/live').length;
  }

  it('opens a later #mv= board without writing it over the saved layout', async () => {
    const fetchMock = vi.fn(okEmpty);
    vi.stubGlobal('fetch', fetchMock);
    try {
      await render(undefined);
      await emit(MV_TOGGLE_EVENT);
      await act(async () => pickerProps.onChange([hostItem, selection[0]!]));
      expect(readLayout('host').selectedItems).toEqual([selection[0]]);
      await act(async () => { window.location.hash = '#mv=y:VQvbdJB8aD8'; });
      await settle();
      expect(liveCalls(fetchMock)).toBe(1);
      expect(container.querySelector(MV_LINK_IFRAME)).not.toBeNull();
      expect(readLayout('host').selectedItems).toEqual([selection[0]]);
    } finally {
      window.location.hash = '';
    }
  });

  it('keeps an edit made while the #mv= lookup is in flight', async () => {
    let answer!: (value: unknown) => void;
    const fetchMock = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    window.location.hash = '#mv=y:VQvbdJB8aD8';
    try {
      await render(undefined);
      expect(liveCalls(fetchMock)).toBe(1);
      await emit(MV_TOGGLE_EVENT);
      await act(async () => pickerProps.onChange([hostItem, selection[0]!]));
      await act(async () => { answer({ ok: true, json: async () => ({ items: [] }) }); });
      await settle();
      expect(container.querySelector(MV_LINK_IFRAME)).toBeNull();
      expect(container.querySelector('iframe[src*="/embed/guest-video?"]')).not.toBeNull();
      expect(readLayout('host').selectedItems).toEqual([selection[0]]);
    } finally {
      window.location.hash = '';
    }
  });

  it('retries a #mv= lookup that leaving desktop cancelled', async () => {
    let setDesktop!: (matches: boolean) => void;
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: (_: string, listener: (e: { matches: boolean }) => void) => {
        setDesktop = (matches) => listener({ matches });
      },
      removeEventListener() {},
    }));
    let calls = 0;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      calls += 1;
      if (calls > 1) return okEmpty();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.location.hash = '#mv=y:VQvbdJB8aD8';
    try {
      await render(undefined, []);
      expect(liveCalls(fetchMock)).toBe(1);
      await act(async () => setDesktop(false));
      await settle();
      await act(async () => setDesktop(true));
      await settle();
      expect(liveCalls(fetchMock)).toBe(2);
      expect(container.querySelector('.ts-mv-surface.is-active')?.getAttribute('data-tiles')).toBe('2');
      expect(container.querySelector(MV_LINK_IFRAME)).not.toBeNull();
    } finally {
      window.location.hash = '';
    }
  });

  it('lets a shared #mv= board win over automatic entry, without saving either board', async () => {
    writeUiPrefs({ autoEnterMultiView: true });
    let answer!: (value: unknown) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { answer = resolve; })));
    window.location.hash = '#mv=y:VQvbdJB8aD8';
    try {
      await renderSuggestions(['guest'], []);
      await act(async () => { answer({ ok: true, json: async () => ({ items: [] }) }); });
      await settle();
      expect(container.querySelector(MV_LINK_IFRAME)).not.toBeNull();
      expect(container.querySelector('iframe[src*="/embed/guest-video?"]')).toBeNull();
      expect(readLayout('host').selectedItems).toEqual([]);
    } finally {
      window.location.hash = '';
    }
  });

  it('turns a recognised roster stream in #mv= into its roster tile, which polls like a picked one', async () => {
    const roster: LiveCandidate = {
      ...candidates[0]!, id: 'roster-live', platformVideoId: 'VQvbdJB8aD8',
      channel: { ...candidates[0]!.channel, id: 'roster-live' },
    };
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true, json: async () => ({ items: [roster] }) }));
    vi.stubGlobal('fetch', fetchMock);
    window.location.hash = '#mv=y:VQvbdJB8aD8';
    try {
      await render(undefined, []);
      await settle();
      expect(container.querySelector('.ts-mv-surface.is-active')?.getAttribute('data-tiles')).toBe('2');
      expect(container.querySelector(MV_LINK_IFRAME)).not.toBeNull();
      // The recognised tile holds the roster ID, not a pasted-link ID, so the
      // existing 60 s visible-tab roster poll is enabled for it.
      expect(poll.enabled).toBe(true);
      await emit(MV_TOGGLE_EVENT);
      expect(pickerProps.tiles.some((tile) => tile.candidateId === 'roster-live')).toBe(true);
    } finally {
      window.location.hash = '';
    }
  });

  /**
   * Review round 2 (P2-1): a lookup belongs to the fragment it started for.
   * (a) After board A, a pending lookup for B must be cancelled by going Back
   *     to A (already applied), and its late answer must not replace A.
   * (b) Clearing the fragment while a lookup is pending cancels it.
   * (c) A fragment changed without a hashchange (replaceState) is caught when
   *     the lookup returns: the answer is not committed.
   */
  function abortableLookup() {
    const pending: { signal?: AbortSignal; answer: (value: unknown) => void }[] = [];
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise((resolve, reject) => {
      pending.push({ signal: init?.signal ?? undefined, answer: resolve });
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, pending, empty: { ok: true, json: async () => ({ items: [] }) } };
  }
  const OTHER_LINK_IFRAME = 'iframe[src*="/embed/dQw4w9WgXcQ?"]';

  it('keeps board A when Back returns to it while a lookup for B is pending', async () => {
    const { pending, empty } = abortableLookup();
    window.location.hash = '#mv=y:VQvbdJB8aD8';
    try {
      await render(undefined, []);
      await act(async () => { pending[0]!.answer(empty); });
      await settle();
      expect(container.querySelector(MV_LINK_IFRAME)).not.toBeNull();
      await act(async () => { window.location.hash = '#mv=y:dQw4w9WgXcQ'; });
      await settle();
      expect(pending).toHaveLength(2);
      await act(async () => { window.location.hash = '#mv=y:VQvbdJB8aD8'; });
      await settle();
      expect(pending[1]!.signal?.aborted).toBe(true);
      await act(async () => { pending[1]!.answer(empty); });
      await settle();
      expect(container.querySelector(MV_LINK_IFRAME)).not.toBeNull();
      expect(container.querySelector(OTHER_LINK_IFRAME)).toBeNull();
    } finally {
      window.location.hash = '';
    }
  });

  it('cancels a pending #mv= lookup when the fragment is cleared', async () => {
    const { pending, empty } = abortableLookup();
    window.location.hash = '#mv=y:VQvbdJB8aD8';
    try {
      await render(undefined, []);
      expect(pending).toHaveLength(1);
      await act(async () => { window.location.hash = ''; });
      await settle();
      expect(pending[0]!.signal?.aborted).toBe(true);
      await act(async () => { pending[0]!.answer(empty); });
      await settle();
      expect(container.querySelector(MV_LINK_IFRAME)).toBeNull();
      expect(container.querySelector('.ts-mv-surface.is-active')).toBeNull();
    } finally {
      window.location.hash = '';
    }
  });

  it('does not commit a lookup for a fragment the URL no longer names', async () => {
    const { pending, empty } = abortableLookup();
    window.location.hash = '#mv=y:VQvbdJB8aD8';
    try {
      await render(undefined, []);
      // replaceState changes the fragment without a hashchange event.
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
      await act(async () => { pending[0]!.answer(empty); });
      await settle();
      expect(container.querySelector(MV_LINK_IFRAME)).toBeNull();
      expect(container.querySelector('.ts-mv-surface.is-active')).toBeNull();
    } finally {
      window.location.hash = '';
    }
  });
});
