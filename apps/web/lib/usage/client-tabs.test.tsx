// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as client from './client';
import * as events from './events';
import { useUsageExposure } from './exposure';
import { installUsageLocks } from './test-support';

// Execute the actual collector in a separate global/window. A privacy tab's custom
// events must never notify the peer; only explicitly delivered storage events do.
const ts = createRequire(join(__dirname, 'client-tabs.test.tsx'))(
  'typescript',
) as typeof import('typescript');
const source = ts.transpileModule(readFileSync(join(__dirname, 'client.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function privacyTab(): typeof client {
  const exports = {};
  runInNewContext(source, {
    exports,
    process: { env: {} }, // Legacy build mode in this isolated transpilation.
    require: (name: string) => {
      if (name === './events') return events;
      throw new Error(`Unexpected module: ${name}`);
    },
    window: new EventTarget(),
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
    location: { pathname: '/privacy' },
    localStorage,
    navigator,
    crypto,
    fetch,
    Event,
    AbortSignal,
    Date,
    setTimeout,
    clearTimeout,
  });
  return exports as typeof client;
}
function pauseNextReservation() {
  const manager = navigator.locks;
  let resume: (() => void) | undefined;
  let captured = false;
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, options: LockOptions, job: () => unknown) =>
        manager.request(name, options, job).then((result) => {
          if (!captured && result && typeof result === 'object' && 'body' in result) {
            captured = true;
            // The shared queue has released this lock. Delay only the sender's
            // continuation, so another tab can acquire it and finish its changes.
            return new Promise((resolve) => {
              resume = () => resolve(result);
            });
          }
          return result;
        }),
    },
  });
  return () => {
    if (!resume) throw new Error('No reservation was captured');
    resume();
  };
}
let stop: () => void;
let stopPrivacy: (() => void) | undefined;
let host: HTMLDivElement;
let root: Root;
const fetcher = vi.fn();
function Surface() {
  useUsageExposure('music', true);
  return <button>Play music</button>;
}
async function deliver(key: string) {
  await act(async () => {
    window.dispatchEvent(
      new StorageEvent('storage', { key, newValue: localStorage.getItem(key) }),
    );
    await vi.advanceTimersByTimeAsync(0);
  });
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-24T14:50:00Z'));
  localStorage.clear();
  installUsageLocks();
  history.replaceState(null, '', '/music');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetcher.mockReset().mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', fetcher);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    stop = client.startUsageCollection(null);
    root.render(<Surface />);
    await vi.advanceTimersByTimeAsync(0);
  });
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    stop();
    stopPrivacy?.();
    stopPrivacy = undefined;
  });
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['timed', 'teardown'] as const)(
  'discards a %s reservation after a completed peer opt-out/opt-in cycle before notifications',
  async (delivery) => {
    // Cover both the default null request and an explicit allow generation.
    if (delivery === 'teardown')
      await act(async () => {
        await client.setUsageOptedOut(false);
        await vi.advanceTimersByTimeAsync(0);
      });
    const original = client.getUsageContext();
    const resume = pauseNextReservation();
    await act(async () => {
      client.trackUsage('notes');
      client.trackEngaged();
      await vi.advanceTimersByTimeAsync(0);
      if (delivery === 'teardown') window.dispatchEvent(new Event('pagehide'));
      await vi.advanceTimersByTimeAsync(delivery === 'timed' ? 15_000 : 0);
    });
    expect(fetcher).not.toHaveBeenCalled();
    const budget = localStorage.getItem(client.USAGE_BUDGET_KEY);
    expect(JSON.parse(budget!).batches).toBe(1);
    const privacy = privacyTab();
    await privacy.setUsageOptedOut(true);
    await privacy.setUsageOptedOut(false);
    expect(localStorage.getItem(client.USAGE_CONSENT_KEY)).toBe(
      localStorage.getItem(client.USAGE_OPTOUT_KEY),
    );
    expect(localStorage.getItem(client.USAGE_STORAGE_KEY)).toBeNull();
    // No sender storage events have been delivered; its promise resumes only now.
    await act(async () => {
      resume();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(localStorage.getItem(client.USAGE_BUDGET_KEY)).toBe(budget);
    await deliver(client.USAGE_OPTOUT_KEY);
    await deliver(client.USAGE_CONSENT_KEY);
    await deliver(client.USAGE_STORAGE_KEY);
    const fresh = client.getUsageContext();
    expect(fresh).not.toBeNull();
    expect(fresh?.visitor).not.toBe(original?.visitor);
    expect(JSON.parse(localStorage.getItem(client.USAGE_STORAGE_KEY)!).flags).toMatchObject({
      succeeded: 0,
      engaged: false,
    });
    expect(localStorage.getItem(client.USAGE_BUDGET_KEY)).toBe(budget);
    await act(async () => {
      client.trackUsage('music');
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetcher.mock.calls[0]![1].body);
    expect(body).toMatchObject({
      visitor: fresh?.visitor,
      // The new success is engaged by definition; the earlier reset was empty.
      flags: { succeeded: 4, engaged: true },
    });
    expect(Object.keys(body)).toEqual(['day', 'visitor', 'account', 'flags', 'limited']);
  },
);

it('discards delivery when the final generation read fails after an enabled context check', async () => {
  const resume = pauseNextReservation();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  const budget = localStorage.getItem(client.USAGE_BUDGET_KEY);
  const getItem = Storage.prototype.getItem;
  let reads = 0;
  let denied = false;
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
    if (key === client.USAGE_OPTOUT_KEY && ++reads === 2) {
      denied = true;
      throw new DOMException('storage unavailable', 'SecurityError');
    }
    return getItem.call(this, key);
  });
  await act(async () => {
    resume();
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(denied).toBe(true);
  expect(fetcher).not.toHaveBeenCalled();
  expect(JSON.parse(budget!).batches).toBe(1);
  expect(localStorage.getItem(client.USAGE_BUDGET_KEY)).toBe(budget);
});

it('preserves a newer committed opt-in when the older opt-out resumes after its marker write', async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  const budget = localStorage.getItem(client.USAGE_BUDGET_KEY);
  const privacy = privacyTab();
  // Model the independent tab running its entire synchronous lock callback while
  // the first tab is suspended at a storage boundary. No lock is held at that
  // boundary; callbacks remain exclusive. Custom events stay in their own window.
  let held = false;
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (_name: string, _options: LockOptions, job: () => unknown) => {
        if (held) throw new Error('Overlapping exclusive callbacks');
        held = true;
        try {
          return Promise.resolve(job());
        } finally {
          held = false;
        }
      },
    },
  });
  const setItem = Storage.prototype.setItem;
  let enable: Promise<void> | undefined;
  let newer: string | null = null;
  let revokedBeforeEnable = false;
  let committedBeforeResume = false;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    setItem.call(this, key, value);
    if (key === client.USAGE_OPTOUT_KEY && value === '1' && !enable) {
      revokedBeforeEnable = client.getUsageContext() === null;
      enable = privacy.setUsageOptedOut(false);
      newer = this.getItem(client.USAGE_OPTOUT_KEY);
      committedBeforeResume =
        newer?.startsWith('allow:') === true &&
        this.getItem(client.USAGE_CONSENT_KEY) === newer;
      // Resume the older opt-out only after the newer allow callback has committed.
    }
  });
  await act(async () => {
    await client.setUsageOptedOut(true);
    await enable;
    await vi.advanceTimersByTimeAsync(0);
  });
  await deliver(client.USAGE_OPTOUT_KEY);
  await deliver(client.USAGE_CONSENT_KEY);
  await deliver(client.USAGE_STORAGE_KEY);
  expect(revokedBeforeEnable).toBe(true);
  expect(committedBeforeResume).toBe(true);
  expect(localStorage.getItem(client.USAGE_OPTOUT_KEY)).toBe(newer);
  expect(localStorage.getItem(client.USAGE_CONSENT_KEY)).toBe(newer);
  expect(client.usageOptedOut()).toBe(false);
  expect(privacy.usageOptedOut()).toBe(false);
  expect(client.getUsagePreferenceError()).toBeNull();
  expect(privacy.getUsagePreferenceError()).toBeNull();
  expect(client.getUsageContext()).not.toBeNull();
  expect(localStorage.getItem(client.USAGE_BUDGET_KEY)).toBe(budget);
});

it.each([false, true])(
  'renews mounted exposure at midnight after peer opt-in (enabling tab publishes identity=%s)',
  async (publishes) => {
    const privacy = privacyTab();
    await privacy.setUsageOptedOut(true);
    await deliver(client.USAGE_OPTOUT_KEY);
    expect(client.getUsageContext()).toBeNull();
    let release = () => {};
    const held = navigator.locks.request(
      client.USAGE_STORAGE_KEY,
      {},
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(0);
    const enabling = privacy.setUsageOptedOut(false);
    // Observe the request while acknowledgement is deliberately blocked behind a lock.
    await deliver(client.USAGE_OPTOUT_KEY);
    expect(client.usageOptedOut()).toBe(true);
    expect(client.getUsageContext()).toBeNull();
    release();
    await Promise.all([held, enabling]);
    expect(client.usageOptedOut()).toBe(false);
    // The enabling tab's custom preference event did not reach this window.
    expect(client.getUsageContext()).toBeNull();
    if (publishes) {
      stopPrivacy = privacy.startUsageCollection(null);
      await vi.advanceTimersByTimeAsync(0);
      await deliver(client.USAGE_STORAGE_KEY);
      stopPrivacy();
      stopPrivacy = undefined;
    }
    await deliver(client.USAGE_CONSENT_KEY);
    const prior = client.getUsageContext();
    expect(prior).not.toBeNull();
    // Delayed duplicate notifications must not invalidate in-progress action tokens.
    const completion = client.captureUsage();
    await deliver(client.USAGE_CONSENT_KEY);
    await deliver(client.USAGE_OPTOUT_KEY);
    expect(client.getUsageContext()).toBe(prior);
    await act(async () => {
      completion('notes');
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(JSON.parse(fetcher.mock.calls.at(-1)![1].body).flags).toMatchObject({
      exposed: 6,
      succeeded: 2,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(Date.parse('2026-09-24T15:00:00Z') + 1 - Date.now());
    });
    expect(client.getUsageContext()).toMatchObject({ day: '2026-09-25' });
    expect(client.getUsageContext()?.visitor).not.toBe(prior?.visitor);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(JSON.parse(fetcher.mock.calls.at(-1)![1].body)).toMatchObject({
      day: '2026-09-25',
      flags: { exposed: 4, succeeded: 0 },
    });
  },
);
