import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearMultiViewState,
  dispatchMultiViewState,
  getLatestMultiViewState,
  subscribeMultiViewState,
  type MultiViewState,
} from './_multi-view-signals';

function readyState(primaryStreamId: string): MultiViewState {
  return {
    primaryStreamId,
    isAvailable: true,
    isActive: false,
    panelOpen: false,
    secondaryCount: 0,
    secondaryLimit: 8,
    secondaryStreams: [],
  };
}

describe('multi-view surface readiness', () => {
  beforeEach(() => {
    vi.stubGlobal('window', new EventTarget());
  });

  afterEach(() => {
    const state = getLatestMultiViewState();
    if (state) clearMultiViewState(state.primaryStreamId);
    vi.unstubAllGlobals();
  });

  it('does not reuse readiness when revisiting the same stream', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeMultiViewState(listener);
    dispatchMultiViewState(readyState('host'));
    expect(getLatestMultiViewState()?.isAvailable).toBe(true);

    clearMultiViewState('host');
    expect(getLatestMultiViewState()).toMatchObject({
      primaryStreamId: 'host',
      isAvailable: false,
      isActive: false,
      secondaryCount: 0,
      secondaryStreams: [],
    });
    expect(listener).toHaveBeenCalledTimes(2);

    // Only the new surface's readiness can enable auto-entry on the return.
    dispatchMultiViewState(readyState('host'));
    expect(getLatestMultiViewState()?.isAvailable).toBe(true);
    unsubscribe();
    clearMultiViewState('host');
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('does not retire a different primary that has already become ready', () => {
    const next = readyState('next-host');
    dispatchMultiViewState(next);
    clearMultiViewState('previous-host');
    expect(getLatestMultiViewState()).toBe(next);
  });
});
