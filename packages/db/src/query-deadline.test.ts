import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { currentQueryAbortSignal } from './query-abort';
import { QueryDeadlineError, withQueryDeadline } from './query-deadline';

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); });

it('aborts work at its deadline and rejects a late continuation before SQL dispatch', async () => {
  let resume!: () => void;
  let signal!: AbortSignal;
  const sql = vi.fn();
  let continuation!: Promise<void>;
  const result = withQueryDeadline(100, async (owner) => {
    signal = owner;
    continuation = (async () => {
      await new Promise<void>((resolve) => { resume = resolve; });
      currentQueryAbortSignal();
      sql();
    })();
    return continuation;
  }).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(100);
  expect(await result).toBeInstanceOf(QueryDeadlineError);
  expect(signal.aborted).toBe(true);
  resume();
  await expect(continuation).rejects.toBeInstanceOf(QueryDeadlineError);
  expect(sql).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('refuses late dispatch when wall time advances before suspended timers run', async () => {
  let resume!: () => void;
  const sql = vi.fn();
  const pending = withQueryDeadline(100, async () => {
    await new Promise<void>((resolve) => { resume = resolve; });
    currentQueryAbortSignal();
    sql();
  });
  const outcome = expect(pending).rejects.toBeInstanceOf(QueryDeadlineError);
  vi.setSystemTime(Date.now() + 101);
  resume();
  await outcome;
  expect(sql).not.toHaveBeenCalled();
});

it('inherits owner cancellation without cancelling a shared fill owned by its own deadline', async () => {
  const parent = new AbortController();
  let child!: AbortSignal;
  let shared!: AbortSignal;
  let finish!: () => void;
  let fill!: Promise<void>;
  const request = withQueryDeadline(100, async () => {
    fill = withQueryDeadline(200, async (signal) => {
      shared = signal;
      await new Promise<void>((resolve) => { finish = resolve; });
    }, { detached: true });
    return withQueryDeadline(100, async (signal) => {
      child = signal;
      await new Promise(() => {});
    });
  }, { signal: parent.signal }).catch((error: unknown) => error);
  const reason = new Error('viewer left');
  parent.abort(reason);
  expect(await request).toBe(reason);
  expect(child.aborted).toBe(true);
  expect(shared.aborted).toBe(false);
  finish();
  await fill;
  expect(vi.getTimerCount()).toBe(0);
});

it('never starts work with an already-aborted owner and removes listeners on success', async () => {
  const parent = new AbortController();
  const remove = vi.spyOn(parent.signal, 'removeEventListener');
  expect(await withQueryDeadline(100, async () => 1, { signal: parent.signal })).toBe(1);
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  parent.abort();
  const run = vi.fn();
  await expect(withQueryDeadline(100, run, { signal: parent.signal })).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
