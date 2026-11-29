import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** One shared browser profile: storage and Web Locks are shared by all tabs. */
function browser({ storageBlocked = false } = {}) {
  const store = new Map<string, string>();
  // Runs once right after a read of `key`: another tab's write landing inside
  // this tab's read-modify-write, as can happen across processes.
  const afterRead = new Map<string, () => void>();
  const localStorage = {
    getItem: (k: string) => {
      if (storageBlocked) throw new DOMException('blocked', 'SecurityError');
      const value = store.get(k) ?? null;
      const hook = afterRead.get(k);
      afterRead.delete(k);
      hook?.();
      return value;
    },
    setItem: (k: string, v: string) => {
      if (storageBlocked) throw new DOMException('blocked', 'SecurityError');
      store.set(k, v);
    },
    removeItem: (k: string) => {
      if (storageBlocked) throw new DOMException('blocked', 'SecurityError');
      store.delete(k);
    },
  };
  // Web Locks semantics: exclusive per name; waiters queue in order; an
  // ifAvailable request gets null whenever the lock is held OR requested,
  // decided synchronously (it never joins the queue).
  const tails = new Map<string, Promise<void>>();
  const outstanding = new Map<string, number>();
  const locks = {
    request: async (name: string, opts: { ifAvailable?: boolean }, cb: (lock: object | null) => Promise<void>) => {
      if (opts.ifAvailable && (outstanding.get(name) ?? 0) > 0) return cb(null);
      outstanding.set(name, (outstanding.get(name) ?? 0) + 1);
      const previous = tails.get(name) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((r) => { release = r; });
      tails.set(name, previous.then(() => mine));
      await previous;
      try {
        return await cb({});
      } finally {
        outstanding.set(name, outstanding.get(name)! - 1);
        release();
      }
    },
  };
  return { store, localStorage, locks, afterRead };
}

/** A fresh module instance = a new tab or a full page load. */
async function tab(profile: ReturnType<typeof browser>, { webLocks = true } = {}) {
  vi.resetModules();
  vi.stubGlobal('window', Object.assign(new EventTarget(), { localStorage: profile.localStorage }));
  vi.stubGlobal('localStorage', profile.localStorage);
  vi.stubGlobal('navigator', webLocks ? { locks: profile.locks } : {});
  return import('./seen');
}

describe('release-note seen state', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ latest: '2026-09-30' })));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('asks at most once per six hours across page loads', async () => {
    const profile = browser();
    await (await tab(profile)).refreshLatestRelease();
    await (await tab(profile)).refreshLatestRelease();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never fetches when storage is blocked (no durable throttle, optional feature)', async () => {
    const profile = browser({ storageBlocked: true });
    for (let i = 0; i < 3; i++) await (await tab(profile)).refreshLatestRelease();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('backs off after a failure instead of retrying on every load', async () => {
    fetchMock.mockResolvedValue(new Response('down', { status: 503 }));
    const profile = browser();
    await (await tab(profile)).refreshLatestRelease();
    await (await tab(profile)).refreshLatestRelease();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends one request when two tabs start together', async () => {
    let release!: () => void;
    fetchMock.mockImplementation(
      () => new Promise((resolve) => { release = () => resolve(new Response(JSON.stringify({ latest: '2026-09-30' }))); }),
    );
    const profile = browser();
    const a = (await tab(profile)).refreshLatestRelease();
    const b = (await tab(profile)).refreshLatestRelease();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    release();
    await Promise.all([a, b]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the dot when an older cached page is opened after learning of a newer release', async () => {
    const profile = browser();
    const seen = await tab(profile);
    await seen.refreshLatestRelease(); // learns 2026-09-30
    expect(seen.hasUnseenRelease()).toBe(true);
    await seen.markReleaseSeen('2026-09-28'); // stale CDN copy of /updates
    expect(seen.hasUnseenRelease()).toBe(true);
    await seen.markReleaseSeen('2026-09-30');
    expect(seen.hasUnseenRelease()).toBe(false);
  });

  it('shows no dot when the newest release was unpublished after being seen', async () => {
    const profile = browser();
    const seen = await tab(profile);
    await seen.markReleaseSeen('2026-09-30');
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ latest: '2026-09-28' })));
    profile.store.delete('ts-updates-latest');
    await seen.refreshLatestRelease();
    expect(seen.hasUnseenRelease()).toBe(false);
  });

  // Review round 2: every writer of the shared records must be coordinated.
  it('a page view cannot erase another tab’s in-flight reservation', async () => {
    const profile = browser();
    profile.store.set('ts-updates-latest', JSON.stringify({ id: '2026-09-28', at: 1, tried: 1 }));
    const reservation = JSON.stringify({ id: '2026-09-28', at: 1, tried: Date.now() });
    // Tab B reserves a check while tab A is between reading and writing.
    profile.afterRead.set('ts-updates-latest', () => profile.store.set('ts-updates-latest', reservation));
    profile.afterRead.set('ts-updates-seen', () => profile.store.set('ts-updates-latest', reservation));
    await (await tab(profile)).markReleaseSeen('2026-09-30');
    expect(profile.store.get('ts-updates-latest')).toBe(reservation);
  });

  it('“seen” never moves backwards across tabs', async () => {
    const profile = browser();
    const a = await tab(profile);
    const b = await tab(profile);
    await Promise.all([a.markReleaseSeen('2026-09-28'), b.markReleaseSeen('2026-09-30'), a.markReleaseSeen('2026-09-27')]);
    expect(profile.store.get('ts-updates-seen')).toBe('2026-09-30');
  });

  it('turns the dot off entirely without Web Locks instead of running unlocked', async () => {
    const profile = browser();
    const seen = await tab(profile, { webLocks: false });
    await seen.refreshLatestRelease();
    await seen.markReleaseSeen('2026-09-28');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(seen.hasUnseenRelease()).toBe(false);
  });

  // Review round 3: the two records must not contend for one lock.
  it('records “seen” while another tab’s /latest request is still in flight', async () => {
    const profile = browser();
    profile.store.set('ts-updates-latest', JSON.stringify({ id: '2026-09-30', at: 1, tried: 1 }));
    let answer!: (r: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((r) => { answer = r; }));
    const a = await tab(profile);
    const check = a.refreshLatestRelease(); // stalls on the network
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const b = await tab(profile);
    await b.markReleaseSeen('2026-09-30'); // must not wait for A's request
    expect(profile.store.get('ts-updates-seen')).toBe('2026-09-30');
    expect(b.hasUnseenRelease()).toBe(false);
    answer(new Response(JSON.stringify({ latest: '2026-09-30' })));
    await check;
  });

  it('does not skip a due check because a page view is writing “seen”', async () => {
    const profile = browser();
    const a = await tab(profile);
    const b = await tab(profile);
    await Promise.all([a.markReleaseSeen('2026-09-28'), b.refreshLatestRelease()]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(profile.store.get('ts-updates-latest')!).id).toBe('2026-09-30');
  });
});
