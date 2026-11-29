import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LEGACY_UI_PREFS_STORAGE_KEY,
  UI_PREFS_EVENT,
  UI_PREFS_STORAGE_KEY,
  defaultUiPrefs,
  readUiPrefs,
  writeUiPrefs,
  type UiPrefs,
} from './ui-prefs';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.values.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

class TestCustomEvent<T = unknown> extends Event {
  readonly detail: T;

  constructor(type: string, eventInitDict?: CustomEventInit<T>) {
    super(type);
    this.detail = eventInitDict?.detail as T;
  }
}

let originalWindow: (Window & typeof globalThis) | undefined;
let originalCustomEvent: typeof CustomEvent | undefined;

function installWindow(storage: Storage = new MemoryStorage()) {
  const events: Event[] = [];
  const dispatchEvent = vi.fn((event: Event) => {
    events.push(event);
    return true;
  });
  const fakeWindow = {
    localStorage: storage,
    dispatchEvent,
  } as unknown as Window & typeof globalThis;

  Object.defineProperty(globalThis, 'window', {
    value: fakeWindow,
    configurable: true,
    writable: true,
  });

  return { storage, events, dispatchEvent };
}

/** Fields a test does not exercise, at their defaults. */
const REST = {
  multiViewRestoreLayout: false,
  watchTheater: 'last',
  watchChatCollapsed: 'last',
  watchSubtitles: 'last',
  timeZone: 'local',
  hideViewerCounts: false,
} as const;

function storedPrefs(storage: Storage): UiPrefs | null {
  const raw = storage.getItem(UI_PREFS_STORAGE_KEY);
  return raw ? JSON.parse(raw) as UiPrefs : null;
}

describe('UI preference persistence', () => {
  beforeEach(() => {
    originalWindow = (globalThis as typeof globalThis & { window?: Window & typeof globalThis }).window;
    originalCustomEvent = globalThis.CustomEvent;
    Reflect.deleteProperty(globalThis, 'window');
    if (typeof globalThis.CustomEvent === 'undefined') {
      Object.defineProperty(globalThis, 'CustomEvent', {
        value: TestCustomEvent,
        configurable: true,
        writable: true,
      });
    }
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, 'window');
    } else {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
    if (originalCustomEvent === undefined) {
      Reflect.deleteProperty(globalThis, 'CustomEvent');
    } else {
      Object.defineProperty(globalThis, 'CustomEvent', {
        value: originalCustomEvent,
        configurable: true,
        writable: true,
      });
    }
    vi.restoreAllMocks();
  });

  it('uses safe defaults on the server and with empty storage', () => {
    expect(defaultUiPrefs()).toEqual({
      density: 'cozy',
      showMultiViewSuggestion: true,
      autoEnterMultiView: false,
      multiViewAudioFollowsMain: false,
      ...REST,
    });
    expect(readUiPrefs()).toEqual(defaultUiPrefs());

    installWindow();
    expect(readUiPrefs()).toEqual(defaultUiPrefs());
  });

  it('normalizes persisted values field by field', () => {
    const { storage } = installWindow();
    storage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({
      density: 'unexpected',
      showMultiViewSuggestion: false,
      autoEnterMultiView: true,
      multiViewAudioFollowsMain: 'yes',
    }));

    expect(readUiPrefs()).toEqual({
      density: 'cozy',
      showMultiViewSuggestion: false,
      autoEnterMultiView: true,
      multiViewAudioFollowsMain: false,
      ...REST,
    });
  });

  it('drops the retired motion override instead of carrying it forward', () => {
    const { storage } = installWindow();
    storage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({
      density: 'compact',
      reducedMotion: 'no-preference',
      showMultiViewSuggestion: true,
      autoEnterMultiView: false,
    }));

    expect(readUiPrefs()).not.toHaveProperty('reducedMotion');
    writeUiPrefs({ multiViewAudioFollowsMain: true });
    expect(storedPrefs(storage)).toEqual({
      density: 'compact',
      showMultiViewSuggestion: true,
      autoEnterMultiView: false,
      multiViewAudioFollowsMain: true,
      ...REST,
    });
  });

  it('migrates v1 visual preferences and retires the unused landing route and motion override', () => {
    const { storage } = installWindow();
    storage.setItem(LEGACY_UI_PREFS_STORAGE_KEY, JSON.stringify({
      density: 'comfortable',
      reducedMotion: 'reduce',
      landingRoute: '/music',
    }));

    const expected: UiPrefs = {
      density: 'comfortable',
      showMultiViewSuggestion: true,
      autoEnterMultiView: false,
      multiViewAudioFollowsMain: false,
      ...REST,
    };
    expect(readUiPrefs()).toEqual(expected);
    expect(storedPrefs(storage)).toEqual(expected);
    expect(storage.getItem(LEGACY_UI_PREFS_STORAGE_KEY)).toBeNull();
    expect(storedPrefs(storage)).not.toHaveProperty('landingRoute');
    expect(storedPrefs(storage)).not.toHaveProperty('reducedMotion');
  });

  it('merges partial writes and broadcasts the normalized preference', () => {
    const { storage, events, dispatchEvent } = installWindow();
    storage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({
      density: 'compact',
      showMultiViewSuggestion: true,
      autoEnterMultiView: false,
      multiViewAudioFollowsMain: false,
      ...REST,
    }));

    const written = writeUiPrefs({
      showMultiViewSuggestion: false,
      autoEnterMultiView: true,
      multiViewAudioFollowsMain: true,
    });

    expect(written).toEqual({
      density: 'compact',
      showMultiViewSuggestion: false,
      autoEnterMultiView: true,
      multiViewAudioFollowsMain: true,
      ...REST,
    });
    expect(storedPrefs(storage)).toEqual(written);
    expect(dispatchEvent).toHaveBeenCalledOnce();
    expect(events[0]?.type).toBe(UI_PREFS_EVENT);
    expect((events[0] as CustomEvent<UiPrefs>).detail).toEqual(written);
  });

  it('defaults the new viewing preferences to today\'s behavior', () => {
    expect(defaultUiPrefs()).toMatchObject({
      multiViewRestoreLayout: false,
      watchTheater: 'last',
      watchChatCollapsed: 'last',
      watchSubtitles: 'last',
      timeZone: 'local',
      hideViewerCounts: false,
    });
  });

  it('keeps valid viewing preferences and resets invalid ones field by field', () => {
    const { storage } = installWindow();
    storage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({
      multiViewRestoreLayout: true,
      watchTheater: 'on',
      watchChatCollapsed: 'sometimes',
      watchSubtitles: 'off',
      timeZone: 'Europe/Paris',
      hideViewerCounts: 1,
    }));

    expect(readUiPrefs()).toMatchObject({
      multiViewRestoreLayout: true,
      watchTheater: 'on',
      watchChatCollapsed: 'last',
      watchSubtitles: 'off',
      timeZone: 'local',
      hideViewerCounts: false,
    });
  });

  it('merges a partial write of viewing preferences without touching the rest', () => {
    const { storage } = installWindow();
    storage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({ density: 'compact', watchTheater: 'on' }));

    const written = writeUiPrefs({ timeZone: 'jst', hideViewerCounts: true, watchTheater: 'bogus' as never });

    expect(written).toMatchObject({ density: 'compact', watchTheater: 'on', timeZone: 'jst', hideViewerCounts: true });
    expect(storedPrefs(storage)).toEqual(written);
  });
});
