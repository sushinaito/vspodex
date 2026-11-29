import { describe, expect, it } from 'vitest';
import {
  isStaleBundleError,
  markAutoReload,
  STALE_BUNDLE_RELOAD_KEY,
  STALE_BUNDLE_RELOAD_WINDOW_MS,
} from './stale-bundle';

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

describe('isStaleBundleError', () => {
  it.each([
    ['webpack class name', Object.assign(new Error('whatever'), { name: 'ChunkLoadError' })],
    ['webpack message', new Error('Loading chunk 4521 failed.\n(error: https://x/_next/static/chunks/a.js)')],
    ['css chunk', new Error('Loading CSS chunk 12 failed (/_next/static/css/x.css)')],
    ['css preload', new Error('Unable to preload CSS for /_next/static/css/x.css')],
    ['chromium dynamic import', new TypeError('Failed to fetch dynamically imported module: https://x/_next/static/chunks/b.js')],
    ['webkit dynamic import', new TypeError('Importing a module script failed.')],
    ['firefox dynamic import', new TypeError('error loading dynamically imported module')],
  ])('recognizes %s', (_label, error) => {
    expect(isStaleBundleError(error)).toBe(true);
  });

  it('walks the cause chain one level down', () => {
    const wrapped = new Error('Server Components render error', {
      cause: new TypeError('Importing a module script failed.'),
    });
    expect(isStaleBundleError(wrapped)).toBe(true);
  });

  it.each([
    ['ordinary error', new Error('canceling statement due to statement timeout')],
    ['generic network failure', new TypeError('Failed to fetch')],
    ['null', null],
    ['string', 'Loading chunk 1 failed'],
  ])('rejects %s', (_label, error) => {
    expect(isStaleBundleError(error)).toBe(false);
  });
});

describe('markAutoReload', () => {
  it('allows the first reload and stamps the attempt', () => {
    const storage = new MemoryStorage();

    expect(markAutoReload(1_000, storage)).toBe(true);

    expect(storage.getItem(STALE_BUNDLE_RELOAD_KEY)).toBe('1000');
  });

  it('refuses a second reload inside the window', () => {
    const storage = new MemoryStorage();
    markAutoReload(1_000, storage);

    expect(markAutoReload(1_000 + STALE_BUNDLE_RELOAD_WINDOW_MS - 1, storage)).toBe(false);
  });

  it('allows a reload again after the window has passed', () => {
    const storage = new MemoryStorage();
    markAutoReload(1_000, storage);

    expect(markAutoReload(1_000 + STALE_BUNDLE_RELOAD_WINDOW_MS + 1, storage)).toBe(true);
  });

  it('ignores a corrupt stamp instead of blocking the reload', () => {
    const storage = new MemoryStorage();
    storage.setItem(STALE_BUNDLE_RELOAD_KEY, 'not-a-number');

    expect(markAutoReload(5_000, storage)).toBe(true);
  });
});
