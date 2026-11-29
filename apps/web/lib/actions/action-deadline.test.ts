import { currentQueryAbortSignal } from '@tsukimi/db';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ACTION_DEADLINE_MS, ActionTimeoutError, withActionDeadline } from './action-deadline';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  // Read the count before restoring: getTimerCount throws once timers are
  // real, and a leaked timer must never skip the restoration below.
  const leaked = vi.getTimerCount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(leaked).toBe(0);
});

const never = () => new Promise<never>(() => {});
const settle = <T,>(p: Promise<T>) => p.then((v) => v, (e: unknown) => e);

it('rejects at the budget, warns once, and aborts the shared query signal', async () => {
  let signal: AbortSignal | undefined;
  const action = settle(withActionDeadline('t', async (d) => {
    signal = d.signal;
    expect(currentQueryAbortSignal()).toBe(d.signal);
    return d.phase('auth', never);
  }));
  await vi.advanceTimersByTimeAsync(ACTION_DEADLINE_MS - 1);
  expect(signal?.aborted).toBe(false);
  expect(console.warn).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await action).toBeInstanceOf(ActionTimeoutError);
  expect(signal?.aborted).toBe(true);
  expect(console.warn).toHaveBeenCalledOnce();
  expect(vi.mocked(console.warn).mock.calls[0]?.[1]).toMatchObject({ action: 't', phase: 'auth' });
});

it('refuses the next phase once the timer expired, even if the clock has not caught up', async () => {
  const auth = Promise.withResolvers<string>();
  const next = vi.fn(async () => 'late');
  const action = settle(withActionDeadline('t', async (d) => {
    await d.phase('auth', () => auth.promise);
    return d.phase('db', next);
  }));
  await vi.advanceTimersByTimeAsync(ACTION_DEADLINE_MS);
  expect(await action).toBeInstanceOf(ActionTimeoutError);
  // Node timers can run a hair before performance.now() reaches the budget.
  vi.spyOn(performance, 'now').mockReturnValue(ACTION_DEADLINE_MS - 1);
  auth.resolve('ok');
  await vi.advanceTimersByTimeAsync(0);
  expect(next).not.toHaveBeenCalled();
  expect(console.warn).toHaveBeenCalledOnce();
});

it('rejects a step that finishes after the budget before the timer callback runs', async () => {
  const next = vi.fn(async () => 'should not run');
  const action = withActionDeadline('t', async (d) => {
    await d.phase('auth', async () => {
      vi.spyOn(performance, 'now').mockReturnValue(ACTION_DEADLINE_MS + 1);
      return 'late';
    });
    return d.phase('db', next);
  });
  await expect(action).rejects.toBeInstanceOf(ActionTimeoutError);
  expect(next).not.toHaveBeenCalled();
  expect(console.warn).toHaveBeenCalledOnce();
});

it('passes values and genuine errors through by identity, with no diagnostic', async () => {
  const value = { rows: [1] };
  await expect(withActionDeadline('t', async (d) => d.phase('db', async () => value))).resolves.toBe(value);
  const error = new TypeError('unexpected');
  await expect(withActionDeadline('t', async (d) => d.phase('db', async () => { throw error; }))).rejects.toBe(error);
  expect(console.warn).not.toHaveBeenCalled();
});

it('reports the phase that overran and per-phase elapsed time', async () => {
  const auth = Promise.withResolvers<string>();
  const action = settle(withActionDeadline('t', async (d) => {
    await d.phase('auth', () => auth.promise);
    return d.phase('db:profile', never);
  }, { deadlineMs: 5_000 }));
  await vi.advanceTimersByTimeAsync(3_000);
  auth.resolve('ok');
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await action).toBeInstanceOf(ActionTimeoutError);
  expect(vi.mocked(console.warn).mock.calls[0]?.[1]).toMatchObject({
    action: 't', phase: 'db:profile', deadlineMs: 5_000, elapsedMs: 5_000, phaseElapsedMs: 2_000,
  });
});
