import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useVisibleInterval } from './client-query';

// Exercise the effect's scheduling without adding a DOM/test-renderer dependency.
vi.mock('react', () => ({
  useEffect: vi.fn(),
  useRef: (current: unknown) => ({ current }),
  useState: vi.fn(),
}));

let cleanup: (() => void) | void;
let page: EventTarget & { visibilityState: DocumentVisibilityState };

function visibility(state: DocumentVisibilityState) {
  page.visibilityState = state;
  page.dispatchEvent(new Event('visibilitychange'));
}

function pending() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  page = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
  vi.stubGlobal('document', page);
  vi.mocked(useEffect).mockImplementation((setup) => { cleanup = setup(); });
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('useVisibleInterval', () => {
  it('waits for the initial request to finish before starting the interval', async () => {
    const first = pending();
    const poll = vi.fn().mockReturnValueOnce(first.promise);
    useVisibleInterval(poll, 1000);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(poll).toHaveBeenCalledTimes(1);

    first.resolve();
    await vi.advanceTimersByTimeAsync(999);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('coalesces focus events while a request is in flight', async () => {
    const first = pending();
    const poll = vi.fn().mockReturnValueOnce(first.promise);
    useVisibleInterval(poll, 1000);
    visibility('hidden');
    visibility('visible');
    visibility('hidden');
    visibility('visible');
    expect(poll).toHaveBeenCalledTimes(1);

    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('replaces the pending timer when focus triggers an early poll', async () => {
    const poll = vi.fn();
    useVisibleInterval(poll, 1000);
    await vi.advanceTimersByTimeAsync(900);
    visibility('hidden');
    visibility('visible');
    expect(poll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(poll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(900);
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it('skips hidden ticks without replaying them on return', async () => {
    visibility('hidden');
    const poll = vi.fn();
    useVisibleInterval(poll, 1000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(poll).not.toHaveBeenCalled();
    visibility('visible');
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('honors catchUpOnVisible=false', async () => {
    visibility('hidden');
    const poll = vi.fn();
    useVisibleInterval(poll, 1000, { catchUpOnVisible: false });
    await vi.advanceTimersByTimeAsync(500);
    visibility('visible');
    expect(poll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('does not create work while disabled', async () => {
    const poll = vi.fn();
    const listen = vi.spyOn(page, 'addEventListener');
    useVisibleInterval(poll, 1000, { enabled: false });
    visibility('visible');
    await vi.advanceTimersByTimeAsync(5000);
    expect(poll).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts on cleanup and never rearms after the request settles', async () => {
    const first = pending();
    const poll = vi.fn((signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      return first.promise;
    });
    useVisibleInterval(poll, 1000);
    const signal = poll.mock.calls[0]![0];
    cleanup?.();
    expect(signal.aborted).toBe(true);
    first.resolve();
    visibility('visible');
    await vi.advanceTimersByTimeAsync(5000);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears an already-armed timer on cleanup', async () => {
    const poll = vi.fn();
    useVisibleInterval(poll, 1000);
    await vi.advanceTimersByTimeAsync(0);
    cleanup?.();
    await vi.advanceTimersByTimeAsync(5000);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['throw', 'reject'] as const)('keeps the normal delay after a callback %s', async (kind) => {
    const error = new Error('temporary failure');
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const poll = vi.fn().mockImplementationOnce(() => {
      if (kind === 'throw') throw error;
      return Promise.reject(error);
    });
    useVisibleInterval(poll, 1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenCalledWith('[useVisibleInterval]', error);
    await vi.advanceTimersByTimeAsync(999);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('keeps reset identity in the effect dependencies and retires the old loop', async () => {
    const first = pending();
    const oldPoll = vi.fn((signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      return first.promise;
    });
    useVisibleInterval(oldPoll, 1000, { resetKey: 'old-video' });
    // React cleans up the old effect before setting up the changed dependency.
    cleanup?.();
    const newPoll = vi.fn();
    useVisibleInterval(newPoll, 1000, { resetKey: 'new-video' });
    expect(useEffect).toHaveBeenLastCalledWith(expect.any(Function), [1000, true, true, 'new-video']);
    expect(oldPoll.mock.calls[0]![0].aborted).toBe(true);
    expect(newPoll).toHaveBeenCalledTimes(1);
    first.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(oldPoll).toHaveBeenCalledTimes(1);
    expect(newPoll).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('bounds uninterrupted watch polling to one initial call plus four per minute', async () => {
    const poll = vi.fn();
    useVisibleInterval(poll, 15_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(poll).toHaveBeenCalledTimes(5);
  });
});
