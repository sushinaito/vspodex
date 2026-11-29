import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOCAL_MUSIC_PREFERENCE_EVENT,
  LOCAL_MUSIC_PREFERENCE_STORAGE_KEY,
  defaultLocalMusicPreference,
  readLocalMusicPreference,
  writeLocalMusicPreference,
  type LocalMusicPreference,
} from './local-pref';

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

class ThrowingStorage extends MemoryStorage {
  override setItem(): void {
    throw new Error('storage unavailable');
  }

  override removeItem(): void {
    throw new Error('storage unavailable');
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

function storedPreference(storage: Storage): LocalMusicPreference | null {
  const raw = storage.getItem(LOCAL_MUSIC_PREFERENCE_STORAGE_KEY);
  return raw ? JSON.parse(raw) as LocalMusicPreference : null;
}

describe('local music preference persistence', () => {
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

  it('returns the default preference on the server or when storage is empty', () => {
    expect(defaultLocalMusicPreference()).toEqual({
      performanceId: null,
      autoplayEnabled: false,
      volume: 60,
      resumePositionSeconds: 0,
    });
    expect(readLocalMusicPreference()).toEqual(defaultLocalMusicPreference());

    installWindow();
    expect(readLocalMusicPreference()).toEqual(defaultLocalMusicPreference());
  });

  it('falls back to defaults for malformed JSON', () => {
    const { storage } = installWindow();
    storage.setItem(LOCAL_MUSIC_PREFERENCE_STORAGE_KEY, '{not-json');

    expect(readLocalMusicPreference()).toEqual(defaultLocalMusicPreference());
  });

  it('normalizes persisted values when reading', () => {
    const { storage } = installWindow();
    storage.setItem(
      LOCAL_MUSIC_PREFERENCE_STORAGE_KEY,
      JSON.stringify({
        performanceId: 'perf-1',
        autoplayEnabled: 'yes',
        volume: 150.4,
        resumePositionSeconds: 50_000,
      }),
    );

    expect(readLocalMusicPreference()).toEqual({
      performanceId: 'perf-1',
      autoplayEnabled: false,
      volume: 100,
      resumePositionSeconds: 43_200,
    });
  });

  it('writes a normalized preference and dispatches a change event', () => {
    const { storage, events, dispatchEvent } = installWindow();

    writeLocalMusicPreference({
      performanceId: 'perf-1',
      autoplayEnabled: true,
      volume: 89.6,
      resumePositionSeconds: 123.4,
    });

    const expected = {
      performanceId: 'perf-1',
      autoplayEnabled: true,
      volume: 90,
      resumePositionSeconds: 123,
    };
    expect(storedPreference(storage)).toEqual(expected);
    expect(dispatchEvent).toHaveBeenCalledOnce();
    expect(events[0]?.type).toBe(LOCAL_MUSIC_PREFERENCE_EVENT);
    expect((events[0] as CustomEvent<LocalMusicPreference>).detail).toEqual(expected);
  });

  it('preserves resume position for the same track and resets it for a new track', () => {
    const { storage } = installWindow();

    writeLocalMusicPreference({
      performanceId: 'perf-1',
      autoplayEnabled: true,
      volume: 60,
      resumePositionSeconds: 42,
    });
    writeLocalMusicPreference({
      performanceId: 'perf-1',
      autoplayEnabled: false,
      volume: 40,
    });
    expect(storedPreference(storage)).toMatchObject({
      performanceId: 'perf-1',
      autoplayEnabled: false,
      volume: 40,
      resumePositionSeconds: 42,
    });

    writeLocalMusicPreference({
      performanceId: 'perf-2',
      autoplayEnabled: true,
      volume: 30,
    });
    expect(storedPreference(storage)).toMatchObject({
      performanceId: 'perf-2',
      resumePositionSeconds: 0,
    });
  });

  it('removes storage and disables autoplay when clearing the track', () => {
    const { storage, events } = installWindow();
    storage.setItem(
      LOCAL_MUSIC_PREFERENCE_STORAGE_KEY,
      JSON.stringify({
        performanceId: 'perf-1',
        autoplayEnabled: true,
        volume: 60,
        resumePositionSeconds: 42,
      }),
    );

    writeLocalMusicPreference({
      performanceId: null,
      autoplayEnabled: true,
      volume: 55,
    });

    expect(storage.getItem(LOCAL_MUSIC_PREFERENCE_STORAGE_KEY)).toBeNull();
    expect((events[0] as CustomEvent<LocalMusicPreference>).detail).toEqual({
      performanceId: null,
      autoplayEnabled: false,
      volume: 55,
      resumePositionSeconds: 0,
    });
  });

  it('still dispatches an event when localStorage throws', () => {
    const { events } = installWindow(new ThrowingStorage());

    expect(() => writeLocalMusicPreference({
      performanceId: 'perf-1',
      autoplayEnabled: true,
      volume: 60,
    })).not.toThrow();
    expect((events[0] as CustomEvent<LocalMusicPreference>).detail).toMatchObject({
      performanceId: 'perf-1',
      autoplayEnabled: true,
    });
  });
});
