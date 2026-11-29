// @vitest-environment jsdom
import { act } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { playbackBridge, useTrackPlaybackState } from './playback-bridge';

vi.mock('@/lib/actions/listening', () => ({ recordPlayAction: vi.fn() }));

it('hydrates from server duration when another boundary has already warmed the device cache', async () => {
  const trackId = 'hydration-duration-track';
  function Duration() {
    return <span>{useTrackPlaybackState(trackId, 192).duration}</span>;
  }
  const container = document.createElement('div');
  container.innerHTML = renderToString(<Duration />);
  expect(container.textContent).toBe('192');
  // A previously hydrated player can populate this before the hero hydrates.
  playbackBridge.recordTrackDuration(trackId, 191);
  const onRecoverableError = vi.fn();
  document.body.append(container);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let root: ReturnType<typeof hydrateRoot> | undefined;
  try {
    await act(async () => { root = hydrateRoot(container, <Duration />, { onRecoverableError }); });
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(container.textContent).toBe('191');
  } finally {
    await act(async () => root?.unmount());
    container.remove();
    localStorage.clear();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  }
});
