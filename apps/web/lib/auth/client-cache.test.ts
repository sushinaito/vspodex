import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FOLLOWED_RAIL_CACHE_KEY,
  VIEWER_PROFILE_CACHE_KEY,
  clearChromeIdentityCaches,
  readCachedViewerProfile,
  writeCachedViewerProfile,
} from './client-cache';
import type { ViewerProfile } from '@/lib/auth/viewer-profile';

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
  override getItem(): string | null {
    throw new Error('storage unavailable');
  }

  override setItem(): void {
    throw new Error('storage unavailable');
  }

  override removeItem(): void {
    throw new Error('storage unavailable');
  }
}

let originalWindow: (Window & typeof globalThis) | undefined;

function installWindow(storage: Storage = new MemoryStorage()) {
  const fakeWindow = { localStorage: storage } as unknown as Window & typeof globalThis;
  Object.defineProperty(globalThis, 'window', {
    value: fakeWindow,
    configurable: true,
    writable: true,
  });
  return storage;
}

const profile = (over: Partial<ViewerProfile> = {}): ViewerProfile => ({
  profileId: 'p1',
  displayName: '月見',
  avatarUrl: 'https://example.test/a.jpg',
  isAdmin: false,
  ...over,
});

beforeEach(() => {
  originalWindow = (globalThis as typeof globalThis & { window?: Window & typeof globalThis })
    .window;
  Reflect.deleteProperty(globalThis, 'window');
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
});

describe('cached viewer profile', () => {
  it('round-trips a profile for the same uid', () => {
    installWindow();
    writeCachedViewerProfile('uid-1', profile());
    expect(readCachedViewerProfile('uid-1')).toEqual(profile());
  });

  it('refuses to answer for a different uid', () => {
    installWindow();
    writeCachedViewerProfile('uid-1', profile());
    expect(readCachedViewerProfile('uid-2')).toBeNull();
  });

  it('drops the entry when the server answers "no session"', () => {
    const storage = installWindow();
    writeCachedViewerProfile('uid-1', profile());
    writeCachedViewerProfile('uid-1', null);
    expect(storage.getItem(VIEWER_PROFILE_CACHE_KEY)).toBeNull();
  });

  it('rejects malformed payloads instead of throwing', () => {
    const storage = installWindow();
    storage.setItem(VIEWER_PROFILE_CACHE_KEY, 'not json');
    expect(readCachedViewerProfile('uid-1')).toBeNull();
    storage.setItem(VIEWER_PROFILE_CACHE_KEY, JSON.stringify({ uid: 'uid-1', profile: { displayName: 7 } }));
    expect(readCachedViewerProfile('uid-1')).toBeNull();
  });

  it('normalises non-string optional fields to null', () => {
    const storage = installWindow();
    storage.setItem(
      VIEWER_PROFILE_CACHE_KEY,
      JSON.stringify({
        uid: 'uid-1',
        profile: { displayName: '月見', isAdmin: true, profileId: 9, avatarUrl: 9 },
      }),
    );
    expect(readCachedViewerProfile('uid-1')).toEqual({
      profileId: null,
      displayName: '月見',
      avatarUrl: null,
      isAdmin: true,
    });
  });
});

describe('clearChromeIdentityCaches', () => {
  it('removes the profile entry and evicts the retired rail entry', () => {
    const storage = installWindow();
    writeCachedViewerProfile('uid-1', profile());
    storage.setItem(FOLLOWED_RAIL_CACHE_KEY, JSON.stringify({ uid: 'uid-1', ids: ['a'] }));
    clearChromeIdentityCaches();
    expect(storage.getItem(VIEWER_PROFILE_CACHE_KEY)).toBeNull();
    expect(storage.getItem(FOLLOWED_RAIL_CACHE_KEY)).toBeNull();
  });
});

describe('degraded environments', () => {
  it('is inert without a window', () => {
    expect(readCachedViewerProfile('uid-1')).toBeNull();
    expect(() => writeCachedViewerProfile('uid-1', profile())).not.toThrow();
    expect(() => clearChromeIdentityCaches()).not.toThrow();
  });

  it('swallows storage failures', () => {
    installWindow(new ThrowingStorage());
    expect(readCachedViewerProfile('uid-1')).toBeNull();
    expect(() => writeCachedViewerProfile('uid-1', profile())).not.toThrow();
    expect(() => clearChromeIdentityCaches()).not.toThrow();
  });
});
