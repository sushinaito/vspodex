// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UI_PREFS_STORAGE_KEY,
  getUiPrefsSnapshot,
  subscribeUiPrefs,
  writeUiPrefs,
} from './ui-prefs';

// Components (LocalTime renders dozens of times per page) read the prefs via
// useSyncExternalStore: the snapshot must be a stable object that changes
// only when the stored preferences do.
describe('UI preference snapshot store', () => {
  let unsubscribe: (() => void) | undefined;
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    unsubscribe?.();
    unsubscribe = undefined;
    localStorage.clear();
  });

  it('returns the same object until the preferences change', () => {
    unsubscribe = subscribeUiPrefs(() => {});
    const first = getUiPrefsSnapshot();
    expect(getUiPrefsSnapshot()).toBe(first);
    writeUiPrefs({ timeZone: 'jst' });
    const second = getUiPrefsSnapshot();
    expect(second).not.toBe(first);
    expect(second.timeZone).toBe('jst');
    expect(getUiPrefsSnapshot()).toBe(second);
  });

  it('notifies subscribers of same-tab writes and other-tab storage changes', () => {
    const onChange = vi.fn();
    unsubscribe = subscribeUiPrefs(onChange);
    writeUiPrefs({ hideViewerCounts: true });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(getUiPrefsSnapshot().hideViewerCounts).toBe(true);

    localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({ hideViewerCounts: false, timeZone: 'jst' }));
    window.dispatchEvent(new StorageEvent('storage', { key: UI_PREFS_STORAGE_KEY }));
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(getUiPrefsSnapshot()).toMatchObject({ hideViewerCounts: false, timeZone: 'jst' });
  });

  it('re-reads storage changed while nothing was subscribed', () => {
    unsubscribe = subscribeUiPrefs(() => {});
    expect(getUiPrefsSnapshot().timeZone).toBe('local');
    unsubscribe();
    unsubscribe = undefined;
    // Another tab wrote while this page had no subscribers (no event seen).
    localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({ timeZone: 'jst' }));
    unsubscribe = subscribeUiPrefs(() => {});
    expect(getUiPrefsSnapshot().timeZone).toBe('jst');
  });

  it('keeps the same snapshot when resubscribing to unchanged storage', () => {
    // Every mounted LocalTime subscribes after hydration; a fresh object here
    // would re-render all of them once for nothing.
    unsubscribe = subscribeUiPrefs(() => {});
    const before = getUiPrefsSnapshot();
    unsubscribe();
    unsubscribe = subscribeUiPrefs(() => {});
    expect(getUiPrefsSnapshot()).toBe(before);
  });
});
