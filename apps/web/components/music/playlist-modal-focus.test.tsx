// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeletePlaylistModal, PlaylistToolModal } from './playlist-detail';
import { I18nProvider } from '@/components/i18n-provider';
import type { MusicPlaylist } from '@/lib/playlists/types';
import { MultiViewPicker, type MultiViewPickerLabels } from '@/components/multi-view-picker';
vi.mock('@/lib/actions/playlists', () => ({}));
vi.mock('@/components/music-playlist-provider', () => ({ useMusicPlaylists: () => ({}) }));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{ width: 1 }] as unknown as DOMRectList);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { callback(0); return 1; });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function key(key: string, shiftKey = false) {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
}
it('focuses Cancel after the portal mount, wraps Tab and restores the trigger without deleting', async () => {
  const confirm = vi.fn();
  function App() {
    const [open, setOpen] = useState(false);
    return <><button onClick={() => setOpen(true)}>Open</button><button>Background</button>{open && <DeletePlaylistModal playlist={{ name: 'Fixture', items: [] } as unknown as MusicPlaylist} onCancel={() => setOpen(false)} onConfirm={confirm} />}</>;
  }
  await act(async () => root.render(<I18nProvider locale="en"><App /></I18nProvider>));
  const trigger = container.querySelector('button')!;
  trigger.focus(); await act(async () => trigger.click());
  expect(document.activeElement?.textContent).toBe('Cancel');
  await act(async () => key('Tab', true)); expect(document.activeElement?.textContent).toBe('Delete');
  await act(async () => key('Tab')); expect(document.activeElement?.textContent).toBe('Cancel');
  await act(async () => key('Escape'));
  expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(document.activeElement).toBe(trigger);
  expect(confirm).not.toHaveBeenCalled();
});
it('gives nested tool modals sole Escape ownership and restores their opener', async () => {
  function App() {
    const [outer, setOuter] = useState(true); const [inner, setInner] = useState(false);
    return outer && <PlaylistToolModal title="Outer" icon={null} onClose={() => setOuter(false)}><button onClick={() => setInner(true)}>Nested</button>{inner && <PlaylistToolModal title="Inner" icon={null} onClose={() => setInner(false)}><button>Inside</button></PlaylistToolModal>}</PlaylistToolModal>;
  }
  await act(async () => root.render(<I18nProvider locale="en"><App /></I18nProvider>));
  const nested = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Nested')!;
  nested.focus(); await act(async () => nested.click());
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2);
  await act(async () => key('Escape'));
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1); expect(document.activeElement).toBe(nested);
});

it('traps a modal multiview picker but keeps the dock nonmodal', async () => {
  const labels = new Proxy({ viewers: (n: number) => String(n) }, { get: (object, key) => key === 'viewers' ? object.viewers : String(key) }) as unknown as MultiViewPickerLabels;
  const background = document.createElement('button'); document.body.append(background); background.focus();
  const picker = (variant: 'modal' | 'dock') => <MultiViewPicker labels={labels} candidates={[]} tiles={[]} limit={9} canLead={() => true} canRemove={() => true} onChange={() => {}} onClose={() => {}} variant={variant} />;
  await act(async () => root.render(picker('dock')));
  expect(document.activeElement).toBe(background);
  const dockTab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  background.dispatchEvent(dockTab); expect(dockTab.defaultPrevented).toBe(false);
  await act(async () => root.render(picker('modal')));
  expect(document.activeElement?.getAttribute('aria-label')).toBe('close');
  await act(async () => key('Tab', true));
  expect(container.contains(document.activeElement)).toBe(true);
  await act(async () => root.render(picker('dock')));
  expect(document.activeElement).toBe(background); background.remove();
});
