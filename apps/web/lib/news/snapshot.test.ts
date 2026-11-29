import { describe, expect, it } from 'vitest';
import { createSnapshot } from './snapshot';

/** A load whose completion the test controls; resolved values only ever cross calls. */
function gatedLoad() {
  const calls: { at: number; resolve: (value: string) => void }[] = [];
  const load = (now: Date) => new Promise<string>((resolve) => calls.push({ at: now.getTime(), resolve }));
  return { calls, load };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('createSnapshot', () => {
  it('serves the last snapshot inside the TTL without loading', async () => {
    const { calls, load } = gatedLoad();
    const get = createSnapshot(load, 60_000);
    const first = get(new Date(0));
    calls[0]!.resolve('v1');
    expect(await first).toBe('v1');
    expect(await get(new Date(59_000))).toBe('v1');
    expect(calls).toHaveLength(1);
  });

  it('runs one refresh when stale and serves the stale snapshot to concurrent requests meanwhile', async () => {
    const { calls, load } = gatedLoad();
    const get = createSnapshot(load, 60_000);
    const first = get(new Date(0));
    calls[0]!.resolve('v1');
    await first;
    const refresh = get(new Date(61_000));
    const others = await Promise.all(Array.from({ length: 10 }, () => get(new Date(61_500))));
    expect(others).toEqual(Array(10).fill('v1'));
    expect(calls).toHaveLength(2);
    calls[1]!.resolve('v2');
    expect(await refresh).toBe('v2');
    expect(await get(new Date(62_000))).toBe('v2');
  });

  it('never lets an older fill overwrite a newer one', async () => {
    const { calls, load } = gatedLoad();
    const get = createSnapshot(load, 60_000);
    // Two cold requests: nothing to serve yet, so each loads for itself.
    const older = get(new Date(0));
    const newer = get(new Date(1_000));
    calls[1]!.resolve('newer');
    await newer;
    calls[0]!.resolve('older');
    await older;
    expect(await get(new Date(2_000))).toBe('newer');
  });

  it('orders fills by when they started, so equal-millisecond fills never regress', async () => {
    const { calls, load } = gatedLoad();
    const get = createSnapshot(load, 60_000);
    const older = get(new Date(5_000));
    const newer = get(new Date(5_000));
    calls[1]!.resolve('new');
    await newer;
    calls[0]!.resolve('old');
    await older;
    expect(await get(new Date(5_001))).toBe('new');
  });

  it('waits a cooldown after a failed refresh instead of retrying on every request', async () => {
    let attempts = 0;
    let fail = false;
    const get = createSnapshot(async () => {
      attempts++;
      if (fail) throw new Error('down');
      return `v${attempts}`;
    }, 60_000, { retryMs: 10_000 });
    expect(await get(new Date(0))).toBe('v1');
    fail = true;
    expect(await get(new Date(61_000))).toBe('v1');
    for (let at = 61_500; at < 71_000; at += 500) expect(await get(new Date(at))).toBe('v1');
    expect(attempts).toBe(2);
    fail = false;
    expect(await get(new Date(71_500))).toBe('v3');
    expect(attempts).toBe(3);
  });

  it('counts the cooldown from when a slow refresh fails, not from when it started', async () => {
    let clock = 0;
    const { calls, load } = gatedLoad();
    const failing: ((error: Error) => void)[] = [];
    let mode: 'ok' | 'slow-fail' = 'ok';
    const get = createSnapshot((now) => {
      if (mode === 'ok') return load(now);
      calls.push({ at: now.getTime(), resolve: () => {} });
      return new Promise<string>((_, reject) => failing.push(reject));
    }, 60_000, { retryMs: 10_000, clock: () => clock });
    const first = get(new Date(0));
    calls[0]!.resolve('v1');
    await first;
    mode = 'slow-fail';
    clock = 61_000;
    const slow = get(new Date(61_000));
    clock = 76_000; // fifteen seconds later the refresh finally fails
    failing[0]!(new Error('timeout'));
    expect(await slow).toBe('v1');
    expect(await get(new Date(76_001))).toBe('v1');
    expect(await get(new Date(85_000))).toBe('v1');
    expect(calls).toHaveLength(2);
  });

  it('hands the loader the last snapshot, so a part that fails can keep its last good value', async () => {
    const seen: (string | undefined)[] = [];
    const get = createSnapshot(async (_now: Date, previous?: string) => {
      seen.push(previous);
      return `v${seen.length}`;
    }, 60_000);
    await get(new Date(0));
    await get(new Date(61_000));
    expect(seen).toEqual([undefined, 'v1']);
  });

  it('starts a new refresh when an earlier one was abandoned', async () => {
    const { calls, load } = gatedLoad();
    const get = createSnapshot(load, 60_000);
    const first = get(new Date(0));
    calls[0]!.resolve('v1');
    await first;
    void get(new Date(61_000)); // never resolves: its request was cancelled mid-load
    await flush();
    expect(await get(new Date(80_000))).toBe('v1');
    expect(calls).toHaveLength(2);
    const retry = get(new Date(92_000));
    expect(calls).toHaveLength(3);
    calls[2]!.resolve('v3');
    expect(await retry).toBe('v3');
  });

  it('keeps serving the last snapshot when a refresh fails, and rethrows when there is none', async () => {
    let fail = false;
    const get = createSnapshot(async () => {
      if (fail) throw new Error('down');
      return 'v1';
    }, 60_000);
    expect(await get(new Date(0))).toBe('v1');
    fail = true;
    expect(await get(new Date(61_000))).toBe('v1');
    const cold = createSnapshot(async () => { throw new Error('down'); }, 60_000);
    await expect(cold(new Date(0))).rejects.toThrow('down');
  });
});
