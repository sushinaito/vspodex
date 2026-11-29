// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const games = [{ label: 'Apex Legends', count: 3000 }];
const ok = () => Response.json({ games });
const busy = () => Response.json({ games: [], error: 'busy' }, { status: 503, headers: { 'retry-after': '30' } });

// Module state (the cached index and the in-flight fill) is per import.
async function freshModule() {
  vi.resetModules();
  return import('./category-index');
}

describe('loadCategoryIndex', () => {
  const fetch = vi.fn<(input: string) => Promise<Response>>();
  beforeEach(() => {
    fetch.mockReset();
    vi.stubGlobal('fetch', fetch);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 9, 2, 12));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shares one fetch between concurrent callers and keeps the loaded index', async () => {
    const { loadCategoryIndex } = await freshModule();
    fetch.mockResolvedValueOnce(ok());
    const [a, b] = await Promise.all([loadCategoryIndex(), loadCategoryIndex()]);
    expect(a).toBe(b);
    expect(a.games).toEqual(games);
    expect(await loadCategoryIndex()).toBe(a);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('retries a refused fill after a 30 s cool-down instead of keeping the rejection', async () => {
    const { loadCategoryIndex } = await freshModule();
    fetch.mockResolvedValueOnce(busy());
    await expect(loadCategoryIndex()).rejects.toThrow('503');
    // Inside the cool-down every keystroke is refused locally, with no request.
    vi.setSystemTime(Date.UTC(2026, 9, 2, 12, 0, 29));
    await expect(loadCategoryIndex()).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.UTC(2026, 9, 2, 12, 0, 30));
    fetch.mockResolvedValueOnce(ok());
    const state = await loadCategoryIndex();
    expect(state.games).toEqual(games);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await loadCategoryIndex()).toBe(state);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('retries after a network error the same way', async () => {
    const { loadCategoryIndex } = await freshModule();
    fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(loadCategoryIndex()).rejects.toThrow('Failed to fetch');
    vi.setSystemTime(Date.UTC(2026, 9, 2, 12, 0, 30));
    fetch.mockResolvedValueOnce(ok());
    expect((await loadCategoryIndex()).games).toEqual(games);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
