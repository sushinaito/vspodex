// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PlaylistStream, StreamPlaylistSummary } from '@/lib/playlists/types';
const state = vi.hoisted(() => ({
  playlists: [] as StreamPlaylistSummary[], playlist: [] as PlaylistStream[], load: vi.fn(),
  remove: vi.fn(), reorder: vi.fn(), clear: vi.fn(), removeFromPlaylistById: vi.fn(),
}));
vi.mock('@/components/console/queue-provider', () => ({ usePlaylist: () => state }));
vi.mock('@/lib/actions/playlists', () => ({ listStreamPlaylistAction: state.load }));
vi.mock('./_stream-playlist-items', () => ({ StreamPlaylistItems: ({ playlist, remove, reorder, clear }: {
  playlist: PlaylistStream[]; remove: (id: string) => void; reorder: (a: string, b: string) => void; clear: () => void;
}) => <div>{playlist.map((p) => <button key={p.id} onClick={() => remove(p.id)}>{p.title}</button>)}<button onClick={() => reorder('one', 'two')}>Reorder</button><button onClick={() => clear()}>Clear</button></div> }));
import { StreamPlaylists } from './_stream-playlists';
import { I18nProvider } from '@/components/i18n-provider';
let host: HTMLDivElement;
let root: Root;
const item = (id: string) => ({ id, title: id } as PlaylistStream);
const render = () => act(async () => { root.render(<I18nProvider locale="en"><StreamPlaylists /></I18nProvider>); });
const select = (id: string) => act(async () => {
  const el = host.querySelector('select')!; el.value = id; el.dispatchEvent(new Event('change', { bubbles: true }));
});
const click = (label: string) => act(async () => {
  [...host.querySelectorAll('button')].find((button) => button.textContent === label)!.click();
});
beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.playlist = [item('default-stream')];
  state.playlists = [
    { id: 'default', name: 'Play later', isDefault: true, streamIds: ['default-stream'] },
    { id: 'a', name: 'Tournament', isDefault: false, streamIds: ['one', 'two'] },
    { id: 'b', name: 'Empty', isDefault: false, streamIds: [] },
  ];
  state.load.mockResolvedValue({ ok: true, data: [item('one'), item('two')] });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it('loads only the selected custom list and scopes remove, reorder, and clear to it', async () => {
  await render(); expect(state.load).not.toHaveBeenCalled();
  await select('a'); expect(state.load).toHaveBeenCalledTimes(1); expect(state.load).toHaveBeenCalledWith('a');
  expect(host.textContent).toContain('one'); expect(host.textContent).not.toContain('default-stream');
  await click('one'); expect(state.removeFromPlaylistById).toHaveBeenCalledWith('a', 'one');
  await click('Reorder'); expect(state.reorder).toHaveBeenCalledWith('one', 'two', 'a');
  await click('Clear'); expect(state.clear).toHaveBeenCalledWith('a');
  expect(state.remove).not.toHaveBeenCalled();
});

it('reuses metadata when summaries rerender or only item ordering changes', async () => {
  await render(); await select('a');
  state.playlists = state.playlists.map((p) => p.id === 'a' ? { ...p, streamIds: ['two', 'one'] } : { ...p });
  await render();
  expect(state.load).toHaveBeenCalledTimes(1);
  expect([...host.querySelectorAll('button')].slice(0, 2).map((b) => b.textContent)).toEqual(['two', 'one']);
});

it('does not let an earlier list response overwrite the newly selected list', async () => {
  let finish!: (value: unknown) => void;
  state.load.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  await render(); await select('a');
  expect(host.querySelector('[aria-busy="true"]')).not.toBeNull();
  await select('b');
  await act(async () => { finish({ ok: true, data: [item('one')] }); });
  expect(host.querySelector('select')!.value).toBe('b');
  expect(host.textContent).not.toContain('one');
  expect(state.load).toHaveBeenCalledTimes(1);
});

it('shows a retryable error instead of treating a failed read as an empty playlist', async () => {
  state.load.mockRejectedValueOnce(new Error('offline'));
  await render(); await select('a');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Could not load');
  await click('Try again');
  expect(state.load).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).toContain('one');
});

it('prefers a populated custom playlist when Play Later and earlier custom lists are empty', async () => {
  state.playlist = [];
  state.playlists = [state.playlists[0]!, state.playlists[2]!, state.playlists[1]!];
  await render();
  expect(host.querySelector('select')!.value).toBe('a');
  expect(state.load).toHaveBeenCalledWith('a');
});
