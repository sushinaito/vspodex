// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import { StreamCardMenu } from './stream-card-menu';
import type { ConsoleStreamRow } from './types';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

const stream = {
  id: 's1',
  platform: 'youtube',
  platformVideoId: 'abc123',
  title: 'Karaoke',
  status: 'live',
  channel: { id: 'c1', slug: 'sora', displayName: 'Sora', avatarUrl: null, accentColor: null, country: null },
} as unknown as ConsoleStreamRow;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  push.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function open(props: { signedOut: boolean; canSave: boolean; onAddToPlaylist?: () => void }) {
  await act(async () =>
    root.render(
      <I18nProvider locale="en">
        <StreamCardMenu
          stream={stream}
          triggerRef={createRef<HTMLButtonElement>()}
          saved={false}
          onAddToPlaylist={props.onAddToPlaylist ?? (() => {})}
          signedOut={props.signedOut}
          canSave={props.canSave}
        />
      </I18nProvider>,
    ),
  );
  await act(async () => host.querySelector('button')!.click());
  return [...document.querySelectorAll('[role="menuitem"]')] as HTMLElement[];
}

it('offers save, share, platform and channel actions', async () => {
  const items = await open({ signedOut: false, canSave: true });
  expect(items.map((el) => el.textContent)).toEqual([
    'Add to playlist',
    'Share link',
    'Watch on YouTube',
    'Go to Sora',
  ]);
  expect(items[2]!.getAttribute('href')).toBe('https://www.youtube.com/watch?v=abc123');
});

it('opens the playlist picker from the save item', async () => {
  const onAddToPlaylist = vi.fn();
  const items = await open({ signedOut: false, canSave: true, onAddToPlaylist });
  await act(async () => items[0]!.click());
  expect(onAddToPlaylist).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

it('sends signed-out viewers to log in and back', async () => {
  window.history.replaceState(null, '', '/streams/live?game=apex');
  const items = await open({ signedOut: true, canSave: false });
  await act(async () => items[0]!.click());
  expect(push).toHaveBeenCalledWith('/login?next=%2Fstreams%2Flive%3Fgame%3Dapex');
});
