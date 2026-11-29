// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { USAGE_FEATURES } from './events';
import { installUsageLocks } from './test-support';
let client: typeof import('./client');
let stop: (() => void) | undefined;
const fetcher = vi.fn();
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-24T01:00:00Z'));
  localStorage.clear();
  installUsageLocks();
  history.replaceState(null, '', '/');
  Object.defineProperty(navigator, 'doNotTrack', {
    configurable: true,
    value: '0',
  });
  Object.defineProperty(navigator, 'globalPrivacyControl', {
    configurable: true,
    value: false,
  });
  fetcher.mockReset().mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', fetcher);
  client = await import('./client');
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('Cloudflare mode sends browser flags without the signed-in account or cookies', async () => {
  vi.stubEnv('NEXT_PUBLIC_USAGE_IDENTITY_MODE', 'browser');
  stop = client.startUsageCollection('11111111-1111-4111-8111-111111111111');
  await vi.advanceTimersByTimeAsync(0);
  client.trackUsage('notes');
  await vi.advanceTimersByTimeAsync(15_000);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const options = fetcher.mock.calls[0]![1];
  expect(JSON.parse(options.body)).toMatchObject({ account: null, flags: { succeeded: 2 } });
  expect(options.credentials).toBe('omit');
  expect(options.body).not.toContain('11111111-1111-4111-8111-111111111111');
});

it.each(['timed', 'teardown'] as const)(
  'rejects a %s reservation revoked during its identity write without refunding the budget',
  async (delivery) => {
    stop = client.startUsageCollection(null);
    await vi.advanceTimersByTimeAsync(0);
    client.trackUsage('notes');
    await vi.advanceTimersByTimeAsync(0);
    vi.resetModules();
    const privacy = await import('./client');
    const setItem = Storage.prototype.setItem;
    let disable: Promise<void> | undefined;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key === client.USAGE_STORAGE_KEY && JSON.parse(value).batches === 1 && !disable)
        disable = privacy.setUsageOptedOut(true);
      return setItem.call(this, key, value);
    });
    if (delivery === 'teardown') window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(delivery === 'timed' ? 15_000 : 0);
    await disable;
    expect(disable).toBeDefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(client.getUsageContext()).toBeNull();
    expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(client.USAGE_BUDGET_KEY)!).batches).toBe(1);
  },
);

it('frees only collector identity storage to persist opt-out when adding a key exceeds quota', async () => {
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  client.trackUsage('search');
  await vi.advanceTimersByTimeAsync(15_000);
  localStorage.setItem('other-app-data', 'unrelated content');
  const bytes = () =>
    Object.keys(localStorage).reduce(
      (total, key) => total + key.length + localStorage.getItem(key)!.length,
      0,
    );
  const capacity = bytes();
  const budget = localStorage.getItem(client.USAGE_BUDGET_KEY);
  const setItem = Storage.prototype.setItem;
  const failures: string[] = [];
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    const old = this.getItem(key);
    const nextBytes =
      bytes() - (old === null ? 0 : key.length + old.length) + key.length + value.length;
    if (nextBytes > capacity) {
      failures.push(key);
      throw new DOMException('full', 'QuotaExceededError');
    }
    return setItem.call(this, key, value);
  });
  const disable = client.setUsageOptedOut(true);
  expect(client.getUsageContext()).toBeNull();
  await disable;
  expect(failures).toContain(client.USAGE_OPTOUT_KEY);
  expect(client.usageOptedOut()).toBe(true);
  expect(client.getUsagePreferenceError()).toBeNull();
  expect(localStorage.getItem(client.USAGE_CONSENT_KEY)).toBe('deny');
  expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBeNull();
  expect(localStorage.getItem(client.USAGE_BUDGET_KEY)).toBe(budget);
  expect(localStorage.getItem('other-app-data')).toBe('unrelated content');
  vi.resetModules();
  const reloaded = await import('./client');
  expect(reloaded.usageOptedOut()).toBe(true); // Durable even without the request marker.
  client.trackUsage('music');
  await vi.advanceTimersByTimeAsync(300_000);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('stays locally off and reports an unsaved choice when persistence still fails after cleanup', async () => {
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  client.trackUsage('search');
  await vi.advanceTimersByTimeAsync(15_000);
  const budget = localStorage.getItem(client.USAGE_BUDGET_KEY);
  const setItem = Storage.prototype.setItem;
  const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === client.USAGE_OPTOUT_KEY || key === client.USAGE_CONSENT_KEY)
      throw new DOMException('full', 'QuotaExceededError');
    return setItem.call(this, key, value);
  });
  await client.setUsageOptedOut(true);
  expect(client.usageOptedOut()).toBe(true);
  expect(client.getUsagePreferenceError()).toBe(true);
  expect(client.getUsageContext()).toBeNull();
  expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBeNull();
  expect(localStorage.getItem(client.USAGE_BUDGET_KEY)).toBe(budget);
  client.trackUsage('music');
  await vi.advanceTimersByTimeAsync(300_000);
  expect(fetcher).toHaveBeenCalledTimes(1);
  writes.mockRestore();
  await client.setUsageOptedOut(true);
  expect(client.getUsagePreferenceError()).toBeNull();
  expect(client.usageOptedOut()).toBe(true);
  expect(localStorage.getItem(client.USAGE_OPTOUT_KEY)).toBe('1');
});

it('does not let a storage-full deny retry overwrite a newer cross-tab allow request', async () => {
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  let release = () => {};
  const holder = navigator.locks.request(
    client.USAGE_STORAGE_KEY,
    {},
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  await vi.advanceTimersByTimeAsync(0);
  const setItem = Storage.prototype.setItem;
  const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === client.USAGE_OPTOUT_KEY && value === '1')
      throw new DOMException('full', 'QuotaExceededError');
    return setItem.call(this, key, value);
  });
  const disable = client.setUsageOptedOut(true);
  vi.resetModules();
  const second = await import('./client');
  const enable = second.setUsageOptedOut(false);
  const newer = localStorage.getItem(client.USAGE_OPTOUT_KEY);
  release();
  await Promise.all([holder, disable, enable]);
  writes.mockRestore();
  expect(newer).toMatch(/^allow:/);
  expect(localStorage.getItem(client.USAGE_OPTOUT_KEY)).toBe(newer);
  expect(client.usageOptedOut()).toBe(false);
});

it('does not overwrite an allow request arriving during admitted storage-full cleanup', async () => {
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  vi.resetModules();
  const second = await import('./client');
  const setItem = Storage.prototype.setItem;
  let enable: Promise<void> | undefined;
  let newer: string | null = null;
  const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === client.USAGE_OPTOUT_KEY && value === '1')
      throw new DOMException('full', 'QuotaExceededError');
    if (key === client.USAGE_CONSENT_KEY && value === 'deny' && !enable) {
      // The cleanup already passed its supersession check, but requests can be
      // written by another tab before this lock holder persists its deny.
      enable = second.setUsageOptedOut(false);
      newer = this.getItem(client.USAGE_OPTOUT_KEY);
    }
    return setItem.call(this, key, value);
  });
  await client.setUsageOptedOut(true);
  await enable;
  writes.mockRestore();
  expect(enable).toBeDefined();
  expect(newer).toMatch(/^allow:/);
  expect(localStorage.getItem(client.USAGE_OPTOUT_KEY)).toBe(newer);
  expect(localStorage.getItem(client.USAGE_CONSENT_KEY)).toBe(newer);
  expect(client.usageOptedOut()).toBe(false);
  expect(client.getUsagePreferenceError()).toBeNull();
});

it('serializes opt-out behind an admitted writer and never replays its flags on opt-in', async () => {
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  client.trackUsage('search');
  await vi.advanceTimersByTimeAsync(15_000);
  const original = client.getUsageContext();
  vi.resetModules();
  const second = await import('./client');
  const setItem = Storage.prototype.setItem;
  let disable: Promise<void> | undefined;
  const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (
      key === client.USAGE_STORAGE_KEY &&
      JSON.parse(value).flags.succeeded === (64 | 2) &&
      !disable
    ) {
      // A second tab disables after writer admission but before its identity write.
      disable = second.setUsageOptedOut(true);
      expect(client.getUsageContext()).toBeNull();
      // Shared identity cleanup follows this admitted writer under the same lock.
    }
    return setItem.call(this, key, value);
  });
  client.trackUsage('notes');
  await vi.advanceTimersByTimeAsync(0);
  await disable;
  writes.mockRestore();
  expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBeNull();
  expect(JSON.parse(localStorage.getItem(client.USAGE_BUDGET_KEY)!).batches).toBe(1);
  const enable = second.setUsageOptedOut(false);
  expect(client.usageOptedOut()).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  await enable;
  expect(client.getUsageContext()?.epoch).not.toBe(original?.epoch);
  expect(client.getUsageContext()?.visitor).not.toBe(original?.visitor);
  expect(JSON.parse(localStorage.getItem(client.USAGE_STORAGE_KEY)!).flags.succeeded).toBe(0);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('cannot let a queued opt-in override a later opt-out, even in another tab', async () => {
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  vi.resetModules();
  const second = await import('./client');
  const firstDisable = client.setUsageOptedOut(true);
  const enable = second.setUsageOptedOut(false);
  const finalDisable = client.setUsageOptedOut(true);
  await vi.advanceTimersByTimeAsync(0);
  await Promise.all([firstDisable, enable, finalDisable]);
  expect(client.usageOptedOut()).toBe(true);
  expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBeNull();
  expect(client.getUsageContext()).toBeNull();
  client.trackUsage('notes');
  await vi.advanceTimersByTimeAsync(300_000);
  expect(fetcher).not.toHaveBeenCalled();
});

it('preserves a newer opt-out that arrives during an already-admitted opt-in commit', async () => {
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  await client.setUsageOptedOut(true);
  vi.resetModules();
  const second = await import('./client');
  const removeItem = Storage.prototype.removeItem;
  let revoked = false;
  let disable: Promise<void> | undefined;
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key) {
    if (key === client.USAGE_STORAGE_KEY && !revoked) {
      // The enable commit has read its marker while locked; a newer revocation
      // can still arrive before that commit writes its consent acknowledgement.
      revoked = true;
      disable = second.setUsageOptedOut(true);
    }
    return removeItem.call(this, key);
  });
  await client.setUsageOptedOut(false);
  await disable;
  await vi.advanceTimersByTimeAsync(0);
  expect(revoked).toBe(true);
  expect(client.usageOptedOut()).toBe(true);
  expect(localStorage.getItem(client.USAGE_OPTOUT_KEY)).toBe('1');
  expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBeNull();
  expect(client.getUsageContext()).toBeNull();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(fetcher).not.toHaveBeenCalled();
});
it('coalesces feature changes and persists daily deduplication across mounts', async () => {
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  client.trackUsage('notes', 'attempted');
  client.trackUsage('notes');
  client.trackUsage('music');
  await vi.advanceTimersByTimeAsync(15_000);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const body = JSON.parse(fetcher.mock.calls[0]![1].body);
  expect(body.flags.succeeded).toBe(6);
  expect(body.account).toBeNull();
  expect(Object.keys(body)).toEqual(['day', 'visitor', 'account', 'flags', 'limited']);
  stop();
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  client.trackUsage('notes');
  await vi.advanceTimersByTimeAsync(120_000);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it('caps changed batches and sends a terminal partial-coverage flag', async () => {
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  for (const phase of ['exposed', 'attempted', 'succeeded'] as const)
    for (const f of USAGE_FEATURES) {
      client.trackUsage(f.key, phase);
      await vi.advanceTimersByTimeAsync(120_000);
    }
  expect(fetcher).toHaveBeenCalledTimes(9);
  expect(JSON.parse(fetcher.mock.calls[8]![1].body).limited).toBe(true);
  stop();
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  client.trackEngaged();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(fetcher).toHaveBeenCalledTimes(9);
});
it.each(['dnt', 'gpc', 'optout', 'admin'])(
  'does not collect when excluded by %s',
  async (mode) => {
    if (mode === 'dnt') Object.defineProperty(navigator, 'doNotTrack', { value: '1' });
    if (mode === 'gpc')
      Object.defineProperty(navigator, 'globalPrivacyControl', { value: true });
    if (mode === 'optout') localStorage.setItem(client.USAGE_OPTOUT_KEY, '1');
    stop = client.startUsageCollection(null, mode === 'admin');
    await vi.advanceTimersByTimeAsync(0);
    client.trackUsage('notes');
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetcher).not.toHaveBeenCalled();
    expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBeNull();
  },
);
it('rotates anonymous identity at Japan midnight and does not carry prior-day flags', async () => {
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  client.trackUsage('notes');
  await vi.advanceTimersByTimeAsync(15_000);
  await vi.advanceTimersByTimeAsync(Date.parse('2026-09-24T15:00:00Z') + 1 - Date.now());
  client.trackUsage('music');
  await vi.advanceTimersByTimeAsync(15_000);
  const first = JSON.parse(fetcher.mock.calls[0]![1].body);
  const second = JSON.parse(fetcher.mock.calls[1]![1].body);
  expect(second.visitor).not.toBe(first.visitor);
  expect(second.day).toBe('2026-09-25');
  expect(second.flags.succeeded).toBe(4);
});
it('does not retry a denied batch or restore identifiers after opt-out during delivery', async () => {
  let resolve: (v: { ok: boolean }) => void = () => {};
  fetcher.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r;
    }),
  );
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  client.trackUsage('notes');
  await vi.advanceTimersByTimeAsync(15_000);
  localStorage.setItem(client.USAGE_OPTOUT_KEY, '1');
  localStorage.removeItem(client.USAGE_STORAGE_KEY);
  window.dispatchEvent(new Event(client.USAGE_PREFERENCE_EVENT));
  resolve({ ok: true });
  await vi.advanceTimersByTimeAsync(1);
  expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBeNull();
  client.trackUsage('music');
  await vi.advanceTimersByTimeAsync(300_000);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it('keeps late responses from a previous account out of the next account state', async () => {
  let resolve: (v: { ok: boolean }) => void = () => {};
  fetcher.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r;
    }),
  );
  stop = client.startUsageCollection('account-a');
  await vi.advanceTimersByTimeAsync(0);
  client.trackUsage('notes');
  await vi.advanceTimersByTimeAsync(15_000);
  stop();
  stop = client.startUsageCollection('account-b');
  await vi.advanceTimersByTimeAsync(0);
  client.trackUsage('music');
  resolve({ ok: true });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(JSON.parse(localStorage.getItem(client.USAGE_STORAGE_KEY)!).owner).toBe('account-b');
  expect(JSON.parse(fetcher.mock.calls[1]![1].body).flags.succeeded).toBe(4);
});

it.each(['notes', 'favorites', 'playlists'] as const)(
  'drops old-account %s completions across switches and opt-out',
  async (feature) => {
    stop = client.startUsageCollection('account-a');
    await vi.advanceTimersByTimeAsync(0);
    const finish = client.captureUsage();
    finish(feature, 'attempted');
    await vi.advanceTimersByTimeAsync(15_000);
    stop();
    finish(feature); // A completion while no collector exists must not be buffered.
    stop = client.startUsageCollection('account-b');
    await vi.advanceTimersByTimeAsync(0);
    finish(feature);
    await vi.advanceTimersByTimeAsync(120_000);
    const state = JSON.parse(localStorage.getItem(client.USAGE_STORAGE_KEY)!);
    expect(state.owner).toBe('account-b');
    expect(state.flags.succeeded).toBe(0);
    expect(state.flags.engaged).toBe(false);
    const finishB = client.captureUsage();
    localStorage.setItem(client.USAGE_OPTOUT_KEY, '1');
    localStorage.removeItem(client.USAGE_STORAGE_KEY);
    window.dispatchEvent(new Event(client.USAGE_PREFERENCE_EVENT));
    localStorage.removeItem(client.USAGE_OPTOUT_KEY);
    window.dispatchEvent(new Event(client.USAGE_PREFERENCE_EVENT));
    await vi.advanceTimersByTimeAsync(0);
    finishB(feature);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  },
);
it('does not relabel pre-startup or scheduled prior-day flags after midnight', async () => {
  vi.setSystemTime(new Date('2026-09-24T14:59:50Z'));
  client.trackUsage('search');
  vi.setSystemTime(new Date('2026-09-24T15:00:10Z'));
  stop = client.startUsageCollection('a');
  await vi.advanceTimersByTimeAsync(20_000);
  expect(fetcher).not.toHaveBeenCalled();
  vi.setSystemTime(new Date('2026-09-25T14:59:50Z'));
  client.trackUsage('notes');
  await vi.advanceTimersByTimeAsync(20_000);
  expect(fetcher).not.toHaveBeenCalled();
  expect(JSON.parse(localStorage.getItem(client.USAGE_STORAGE_KEY)!).flags.succeeded).toBe(0);
});
it('initializes two anonymous tabs with one canonical identity before either emits', async () => {
  stop = client.startUsageCollection(null);
  vi.resetModules();
  const second = await import('./client');
  const stopSecond = second.startUsageCollection(null);
  try {
    await vi.advanceTimersByTimeAsync(0);
    client.trackUsage('search');
    await vi.advanceTimersByTimeAsync(15_000);
    second.trackUsage('music');
    await vi.advanceTimersByTimeAsync(120_000);
    const bodies = fetcher.mock.calls.map((call) => JSON.parse(call[1].body));
    expect(bodies).toHaveLength(2);
    expect(new Set(bodies.map((body) => body.visitor)).size).toBe(1);
    expect(bodies[1].flags.succeeded).toBe(64 | 4);
  } finally {
    stopSecond();
  }
});
it('shares the last normal and terminal reservations across tabs, including late responses', async () => {
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  for (const feature of USAGE_FEATURES) {
    client.trackUsage(feature.key, 'exposed');
    await vi.advanceTimersByTimeAsync(120_000);
  }
  expect(fetcher).toHaveBeenCalledTimes(7);
  vi.resetModules();
  const second = await import('./client');
  const stopSecond = second.startUsageCollection(null);
  const resolve: Array<(value: { ok: boolean }) => void> = [];
  fetcher.mockImplementation(() => new Promise((r) => resolve.push(r)));
  try {
    await vi.advanceTimersByTimeAsync(0);
    client.trackUsage('notes');
    second.trackUsage('music');
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(9);
    expect(JSON.parse(fetcher.mock.calls[8]![1].body).limited).toBe(true);
    resolve.reverse().forEach((r) => r({ ok: true }));
    await vi.advanceTimersByTimeAsync(0);
    second.trackUsage('search');
    client.trackUsage('favorites');
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetcher).toHaveBeenCalledTimes(9);
    expect(JSON.parse(localStorage.getItem(client.USAGE_BUDGET_KEY)!).batches).toBe(9);
  } finally {
    stopSecond();
  }
});
it('fails closed without cross-tab locks and does not refill the budget on opt-in', async () => {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: undefined,
  });
  stop = client.startUsageCollection(null);
  client.trackUsage('notes');
  await vi.advanceTimersByTimeAsync(20_000);
  expect(fetcher).not.toHaveBeenCalled();
  stop();
  installUsageLocks();
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(0);
  client.trackUsage('notes');
  await vi.advanceTimersByTimeAsync(15_000);
  localStorage.setItem(client.USAGE_OPTOUT_KEY, '1');
  localStorage.removeItem(client.USAGE_STORAGE_KEY);
  window.dispatchEvent(new Event(client.USAGE_PREFERENCE_EVENT));
  localStorage.removeItem(client.USAGE_OPTOUT_KEY);
  window.dispatchEvent(new Event(client.USAGE_PREFERENCE_EVENT));
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(localStorage.getItem(client.USAGE_STORAGE_KEY)!).batches).toBe(1);
});

it('Cloudflare initial visits reserve once across tabs even while delivery is pending', async () => {
  vi.stubEnv('NEXT_PUBLIC_USAGE_IDENTITY_MODE', 'browser');
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const resolve: Array<(value: { ok: boolean }) => void> = [];
  fetcher.mockImplementation(() => new Promise(r => resolve.push(r)));
  stop = client.startUsageCollection(null);
  vi.resetModules();
  const second = await import('./client');
  const stopSecond = second.startUsageCollection(null);
  try {
    await vi.advanceTimersByTimeAsync(15000);
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetcher.mock.calls[0]![1].body).flags).toEqual({ exposed: 0, attempted: 0, succeeded: 0, failed: 0, engaged: false });
    resolve.forEach(r => r({ ok: false }));
    await vi.advanceTimersByTimeAsync(300000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally { stopSecond(); }
});
it.each(['non-OK', 'network rejection'] as const)(
  'closes the shared day after a pending initial visit fails with %s across account replacement',
  async (failure) => {
    vi.stubEnv('NEXT_PUBLIC_USAGE_IDENTITY_MODE', 'browser');
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    let fail = () => {};
    fetcher.mockReturnValueOnce(new Promise((resolve, reject) => {
      fail = () => failure === 'non-OK' ? resolve({ ok: false }) : reject(new TypeError('offline'));
    }));
    stop = client.startUsageCollection(null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const reserved = JSON.parse(localStorage.getItem(client.USAGE_BUDGET_KEY)!);
    const visitor = client.getUsageContext()!.visitor;
    stop();
    stop = client.startUsageCollection('account-b');
    await vi.advanceTimersByTimeAsync(0);
    fail();
    await vi.advanceTimersByTimeAsync(0);
    client.trackUsage('search');
    await vi.advanceTimersByTimeAsync(120_000);
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(client.USAGE_BUDGET_KEY)!)).toEqual({ ...reserved, closed: true });
    expect(JSON.parse(localStorage.getItem(client.USAGE_STORAGE_KEY)!)).toMatchObject({
      visitor, owner: 'account-b', visitReserved: true,
    });
  },
);

it.each(['non-OK', 'network rejection'] as const)(
  'does not close a newer Japan-day budget when the prior initial visit fails with %s',
  async (failure) => {
    vi.stubEnv('NEXT_PUBLIC_USAGE_IDENTITY_MODE', 'browser');
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.setSystemTime(new Date('2026-09-24T14:59:58Z'));
    let fail = () => {};
    fetcher.mockReturnValueOnce(new Promise((resolve, reject) => {
      fail = () => failure === 'non-OK' ? resolve({ ok: false }) : reject(new TypeError('offline'));
    }));
    stop = client.startUsageCollection(null);
    await vi.advanceTimersByTimeAsync(1000);
    stop();
    vi.setSystemTime(new Date('2026-09-24T15:00:01Z'));
    stop = client.startUsageCollection('account-b');
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const budget = localStorage.getItem(client.USAGE_BUDGET_KEY);
    const identity = localStorage.getItem(client.USAGE_STORAGE_KEY);
    fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(localStorage.getItem(client.USAGE_BUDGET_KEY)).toBe(budget);
    expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBe(identity);
    client.trackUsage('search');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetcher).toHaveBeenCalledTimes(3);
    const bodies = fetcher.mock.calls.map(call => JSON.parse(call[1].body));
    expect(bodies[2]).toMatchObject({ day: '2026-09-25', visitor: bodies[1].visitor, flags: { succeeded: 64 } });
    expect(bodies[1].visitor).not.toBe(bodies[0].visitor);
  },
);

it.each(['non-OK', 'network rejection'] as const)(
  'persists late %s failure without restoring an opted-out identity or refilling on opt-in',
  async (failure) => {
    vi.stubEnv('NEXT_PUBLIC_USAGE_IDENTITY_MODE', 'browser');
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    let fail = () => {};
    fetcher.mockReturnValueOnce(new Promise((resolve, reject) => {
      fail = () => failure === 'non-OK' ? resolve({ ok: false }) : reject(new TypeError('offline'));
    }));
    stop = client.startUsageCollection(null);
    await vi.advanceTimersByTimeAsync(1000);
    const reserved = JSON.parse(localStorage.getItem(client.USAGE_BUDGET_KEY)!);
    stop();
    stop = client.startUsageCollection('account-b');
    await vi.advanceTimersByTimeAsync(0);
    await client.setUsageOptedOut(true);
    expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBeNull();
    fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(client.USAGE_BUDGET_KEY)!)).toEqual({ ...reserved, closed: true });
    await client.setUsageOptedOut(false);
    await vi.advanceTimersByTimeAsync(0);
    client.trackUsage('search');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(client.USAGE_BUDGET_KEY)!)).toEqual({ ...reserved, closed: true });
  },
);

it('Cloudflare background-only tabs wait for visibility, including across Japan midnight', async () => {
  vi.stubEnv('NEXT_PUBLIC_USAGE_IDENTITY_MODE', 'browser');
  let visibility = 'hidden';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility as DocumentVisibilityState);
  vi.setSystemTime(new Date('2026-09-24T14:59:00Z'));
  stop = client.startUsageCollection(null);
  await vi.advanceTimersByTimeAsync(120000);
  expect(fetcher).not.toHaveBeenCalled();
  expect(client.getUsageContext()).toBeNull();
  visibility = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(15000);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetcher.mock.calls[0]![1].body).day).toBe('2026-09-25');
  visibility = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(86400000);
  expect(fetcher).toHaveBeenCalledTimes(1);
  visibility = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(15000);
  expect(fetcher).toHaveBeenCalledTimes(2);
  const values=fetcher.mock.calls.map(c=>JSON.parse(c[1].body));
  expect(values[1].day).toBe('2026-09-26');
  expect(values[1].visitor).not.toBe(values[0].visitor);
});
it.each(['dnt', 'gpc', 'optout', 'admin', 'login'])('Cloudflare initial visits honor %s without any feature action', async mode => {
  vi.stubEnv('NEXT_PUBLIC_USAGE_IDENTITY_MODE', 'browser');
  if(mode==='dnt') Object.defineProperty(navigator,'doNotTrack',{value:'1'});
  if(mode==='gpc') Object.defineProperty(navigator,'globalPrivacyControl',{value:true});
  if(mode==='optout') localStorage.setItem(client.USAGE_OPTOUT_KEY,'1');
  if(mode==='login') history.replaceState(null,'','/login');
  stop=client.startUsageCollection(null,mode==='admin');
  await vi.advanceTimersByTimeAsync(300000);
  expect(fetcher).not.toHaveBeenCalled();
});
