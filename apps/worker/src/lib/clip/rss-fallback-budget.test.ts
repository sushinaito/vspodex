import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SqlExecutor } from '@tsukimi/db';
import { ClipQuotaDeferred, type ClipQuotaBudget } from './quota';
import { createClipRssFallbackBudget, resetClipRssFallbackBudget } from './rss-fallback-budget';

// Deterministic executor: each call is one committed reservation unless told otherwise.
function executor() {
  const pending: (() => void)[] = [];
  let hold = false;
  const execute = vi.fn(async () => {
    if (hold) await new Promise<void>(resolve => pending.push(resolve));
    return [{ units_reserved: 1 }];
  });
  return { dbi: { execute } as unknown as SqlExecutor, execute,
    holdNext: () => { hold = true; },
    releaseAll: () => { hold = false; pending.splice(0).forEach(resolve => resolve()); } };
}
const refuse = (reason: 'quota' | 'run_budget'): ClipQuotaBudget =>
  ({ beforeRequest: vi.fn(async () => { throw new ClipQuotaDeferred(reason); }) });
const admit = (): ClipQuotaBudget => ({ beforeRequest: vi.fn(async () => {}) });

beforeEach(() => {
  resetClipRssFallbackBudget(); vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-14T05:00:00Z'));
  vi.stubEnv('YOUTUBE_DAILY_QUOTA_LIMIT', '60000');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it('reports a reservation only after SQL resolves and before shared admission runs', async () => {
  const db = executor();
  const onReserved = vi.fn();
  const parent = { beforeRequest: vi.fn(async () => { expect(onReserved).toHaveBeenCalledTimes(1); }) };
  db.holdNext();
  const attempt = createClipRssFallbackBudget(db.dbi, 'sweep', parent, onReserved).beforeRequest(1);
  await vi.waitFor(() => expect(db.execute).toHaveBeenCalledTimes(1));
  expect(onReserved).not.toHaveBeenCalled();
  db.releaseAll();
  await attempt;
  expect(parent.beforeRequest).toHaveBeenCalledTimes(1);
});

it('queued same-source calls see the first shared refusal before reserving', async () => {
  const db = executor();
  const parent = refuse('quota');
  const reserved = vi.fn();
  const calls = Array.from({ length: 10 }, () =>
    createClipRssFallbackBudget(db.dbi, 'sweep', parent, reserved).beforeRequest(1));
  const results = await Promise.allSettled(calls);
  expect(results.every(r => r.status === 'rejected')).toBe(true);
  expect(db.execute).toHaveBeenCalledTimes(1);
  expect(reserved).toHaveBeenCalledTimes(1);
  expect(parent.beforeRequest).toHaveBeenCalledTimes(1);
  // The push source keeps its own lock and backoff.
  await createClipRssFallbackBudget(db.dbi, 'push', admit()).beforeRequest(1);
  expect(db.execute).toHaveBeenCalledTimes(2);
});

it('cancelled waiters stop at once, never reserve, and cannot let later callers overtake the holder', async () => {
  const db = executor();
  let releaseHolder!: () => void;
  const holderParent = { beforeRequest: vi.fn(() => new Promise<void>(resolve => { releaseHolder = resolve; })) };
  const holder = createClipRssFallbackBudget(db.dbi, 'sweep', holderParent).beforeRequest(1);
  await vi.waitFor(() => expect(holderParent.beforeRequest).toHaveBeenCalledTimes(1));
  const controller = new AbortController();
  const reserved = vi.fn();
  const parent = admit();
  const waiters = Array.from({ length: 9 }, () =>
    createClipRssFallbackBudget(db.dbi, 'sweep', parent, reserved).beforeRequest(1, controller.signal));
  const later = createClipRssFallbackBudget(db.dbi, 'sweep', admit()).beforeRequest(1);
  // Push admission is independent even while the sweep holder is blocked.
  await createClipRssFallbackBudget(db.dbi, 'push', admit()).beforeRequest(1);
  controller.abort();
  expect((await Promise.allSettled(waiters)).every(r => r.status === 'rejected')).toBe(true);
  expect(db.execute).toHaveBeenCalledTimes(2); // holder + push; the later caller still waits
  releaseHolder();
  await holder; await later;
  expect(db.execute).toHaveBeenCalledTimes(3);
  expect(reserved).not.toHaveBeenCalled();
  expect(parent.beforeRequest).not.toHaveBeenCalled();
  await expect(createClipRssFallbackBudget(db.dbi, 'sweep', admit()).beforeRequest(1, AbortSignal.abort())).rejects.toThrow();
  expect(db.execute).toHaveBeenCalledTimes(3);
});

it('scopes a run-budget refusal to its parent and leaves a fresh parent eligible', async () => {
  const db = executor();
  const exhausted = refuse('run_budget');
  await expect(createClipRssFallbackBudget(db.dbi, 'push', exhausted).beforeRequest(1)).rejects.toThrow('run_budget');
  await expect(createClipRssFallbackBudget(db.dbi, 'push', exhausted).beforeRequest(1)).rejects.toThrow('run_budget');
  expect(db.execute).toHaveBeenCalledTimes(1);
  expect(exhausted.beforeRequest).toHaveBeenCalledTimes(1);
  const fresh = admit();
  await createClipRssFallbackBudget(db.dbi, 'push', fresh).beforeRequest(1);
  expect(db.execute).toHaveBeenCalledTimes(2);
  expect(fresh.beforeRequest).toHaveBeenCalledTimes(1);
});

it('pauses the source after a shared refusal or dependency failure until five minutes pass', async () => {
  for (const failure of [refuse('quota'), { beforeRequest: vi.fn(async () => { throw new Error('snapshot offline'); }) }]) {
    resetClipRssFallbackBudget();
    vi.setSystemTime(new Date('2026-09-14T05:00:00Z'));
    const db = executor();
    await expect(createClipRssFallbackBudget(db.dbi, 'sweep', failure).beforeRequest(1)).rejects.toThrow();
    const cached = vi.fn();
    vi.setSystemTime(new Date('2026-09-14T05:04:59Z'));
    await expect(createClipRssFallbackBudget(db.dbi, 'sweep', admit(), cached).beforeRequest(1)).rejects.toThrow('quota');
    expect(cached).not.toHaveBeenCalled();
    expect(db.execute).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-09-14T05:05:00Z'));
    await createClipRssFallbackBudget(db.dbi, 'sweep', admit()).beforeRequest(1);
    expect(db.execute).toHaveBeenCalledTimes(2);
  }
});

it('rechecks a shared refusal at the Pacific quota reset', async () => {
  vi.setSystemTime(new Date('2026-09-14T06:58:00Z'));
  const db = executor();
  await expect(createClipRssFallbackBudget(db.dbi, 'sweep', refuse('quota')).beforeRequest(1)).rejects.toThrow();
  vi.setSystemTime(new Date('2026-09-14T06:59:59Z'));
  await expect(createClipRssFallbackBudget(db.dbi, 'sweep', admit()).beforeRequest(1)).rejects.toThrow('quota');
  vi.setSystemTime(new Date('2026-09-14T07:00:00Z'));
  await createClipRssFallbackBudget(db.dbi, 'sweep', admit()).beforeRequest(1);
  expect(db.execute).toHaveBeenCalledTimes(2);
});
