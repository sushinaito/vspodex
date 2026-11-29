import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ refresh: vi.fn(), reconcile: vi.fn(), shutdown: vi.fn(), sweep: vi.fn() }));
vi.mock('./roster-cache', () => ({ RosterCache: class { refresh = mocks.refresh; } }));
vi.mock('./pool', () => ({ ChatIngestPool: class {
  reconcile = mocks.reconcile;
  shutdown = mocks.shutdown;
  activeIds() { return []; }
  size() { return 0; }
} }));
vi.mock('./freechat-sweep', () => ({ FREECHAT_SWEEP_INTERVAL_MS: 1_800_000, createFreechatSweep: () => ({ sweepOnce: mocks.sweep }) }));
import { runChatReconcileLoop } from './runner';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('ENABLE_CHAT_INGEST', 'true');
  for (const mock of Object.values(mocks)) mock.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('chat initialization retry', () => {
  it('recovers after a failed bootstrap without starting a pool or sweep early', async () => {
    const ctrl = new AbortController();
    const state = vi.fn();
    mocks.refresh.mockRejectedValueOnce(new Error('startup failure')).mockResolvedValue(undefined);
    mocks.reconcile.mockImplementation(async () => { ctrl.abort(); });
    const pending = runChatReconcileLoop({ signal: ctrl.signal, onStateChange: state });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.sweep).not.toHaveBeenCalled();
    expect(state).toHaveBeenCalledWith('degraded');
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    expect(mocks.reconcile).toHaveBeenCalledTimes(1);
    expect(mocks.sweep).not.toHaveBeenCalled();
    expect(mocks.shutdown).toHaveBeenCalledTimes(1);
    expect(state).toHaveBeenCalledWith('running');
    expect(state).toHaveBeenLastCalledWith('stopped');
  });

  it('caps failed bootstrap backoff at five minutes', async () => {
    const ctrl = new AbortController();
    mocks.refresh.mockRejectedValue(new Error('offline'));
    const pending = runChatReconcileLoop({ signal: ctrl.signal });
    await vi.advanceTimersByTimeAsync(0);
    let attempts = 1;
    for (const delay of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(mocks.refresh).toHaveBeenCalledTimes(attempts);
      await vi.advanceTimersByTimeAsync(1);
      attempts += 1;
      expect(mocks.refresh).toHaveBeenCalledTimes(attempts);
    }
    ctrl.abort();
    await pending;
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start after aborting an in-flight bootstrap', async () => {
    const ctrl = new AbortController();
    let finish!: () => void;
    mocks.refresh.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    const pending = runChatReconcileLoop({ signal: ctrl.signal });
    ctrl.abort();
    finish();
    await pending;
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it('stays inert when chat is disabled', async () => {
    vi.stubEnv('ENABLE_CHAT_INGEST', 'false');
    const state = vi.fn();
    await runChatReconcileLoop({ signal: new AbortController().signal, onStateChange: state });
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(state).toHaveBeenCalledWith('disabled');
    expect(vi.getTimerCount()).toBe(0);
  });
});
