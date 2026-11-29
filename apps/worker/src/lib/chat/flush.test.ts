import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NewChatEvent } from '@tsukimi/db';
import { createChatFlusher, type ChatFlushPolicy, type ChatSnapshot } from './flush';

const event = (actionId: string) => ({ actionId }) as NewChatEvent;
const state = (totalMessagesSeen = 0): ChatSnapshot => ({
  aggregate: { totalMessagesSeen, uniqueChattersSeen: 1, peakMessagesPerMinute: 1, scTotalsByCurrency: { JPY: 1_000_000 } },
  lastEventTs: null,
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('chat flush durability', () => {
  it('one slow periodic flush leaves small later arrivals for the next trigger', async () => {
    const hold = deferred();
    let current = state(1);
    const persist = vi.fn().mockImplementationOnce(() => hold.promise).mockResolvedValue(undefined);
    const writer = createChatFlusher(() => current, persist);
    writer.add(event('0'));
    const timer = writer.flush();
    for (let i = 1; i < 20; i++) {
      current = state(i + 1);
      writer.add(event(String(i)));
    }
    hold.resolve();
    await timer;
    expect(persist).toHaveBeenCalledTimes(1);
    expect(writer.size).toBe(19);
    await writer.flush(); // final caller must drain the remainder below 100
    expect(persist.mock.calls.map(([rows]) => rows.length)).toEqual([1, 19]);
    expect(persist.mock.calls[1]?.[1]).toEqual(state(20));
    expect(writer.size).toBe(0);
  });

  it('drains its retained prefix across bounded batches without chasing arrivals', async () => {
    let writer: ReturnType<typeof createChatFlusher>;
    const persist = vi.fn(async (_rows: NewChatEvent[]) => { writer.add(event('later')); });
    writer = createChatFlusher(() => state(), persist, 2);
    for (let i = 0; i < 5; i++) writer.add(event(String(i)));
    await writer.flush();
    expect(persist.mock.calls.map(([rows]) => rows.map((row) => row.actionId)))
      .toEqual([['0', '1'], ['2', '3'], ['4']]);
    expect(writer.size).toBe(3);
  });

  it('retains rejected rows and retries the same batch with the latest aggregates', async () => {
    let current = state(1);
    const persist = vi.fn().mockRejectedValueOnce(new Error('insert failed')).mockResolvedValue(undefined);
    const writer = createChatFlusher(() => current, persist);
    writer.add(event('a'));
    await expect(writer.flush()).rejects.toThrow('insert failed');
    expect(writer.size).toBe(1);
    current = state(2);
    writer.add(event('b'));
    await writer.flush();
    expect(persist.mock.calls[1]).toEqual([[event('a'), event('b')], state(2)]);
    expect(writer.size).toBe(0);
  });

  it('serializes timer, size, and shutdown triggers; never consumes later arrivals', async () => {
    const hold = deferred();
    let active = 0;
    let maxActive = 0;
    const persisted: string[][] = [];
    const writer = createChatFlusher(() => state(), async (rows) => {
      active += 1; maxActive = Math.max(maxActive, active);
      if (persisted.length === 0) await hold.promise;
      persisted.push(rows.map((r) => r.actionId));
      active -= 1;
    }, 2);
    writer.add(event('a')); writer.add(event('b'));
    const first = writer.flush();
    writer.add(event('c'));
    const overlap = writer.flush();
    const shutdown = writer.flush();
    hold.resolve();
    await Promise.all([first, overlap, shutdown]);
    expect(maxActive).toBe(1);
    expect(persisted).toEqual([['a', 'b'], ['c']]);
    expect(writer.size).toBe(0);
  });

  it('finalizes aggregate-only changes arriving during an in-flight flush', async () => {
    const hold = deferred();
    let current = state(1);
    const persist = vi.fn().mockImplementationOnce(() => hold.promise).mockResolvedValue(undefined);
    const writer = createChatFlusher(() => current, persist);
    const timer = writer.flush();
    current = state(2);
    const shutdown = writer.flush();
    hold.resolve();
    await Promise.all([timer, shutdown]);
    expect(persist.mock.calls.map((args) => args[1])).toEqual([state(1), state(2)]);
    await writer.flush();
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it('all overlapping callers see a failure; no eager retry loop consumes a database outage', async () => {
    const hold = deferred();
    const persist = vi.fn(async () => { await hold.promise; throw new Error('offline'); });
    const writer = createChatFlusher(() => state(), persist);
    writer.add(event('a'));
    const calls = [writer.flush(), writer.flush(), writer.flush()];
    const results = Promise.allSettled(calls);
    hold.resolve();
    expect((await results).every((r) => r.status === 'rejected')).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(writer.size).toBe(1);
  });
});

describe('chat flush cadence policy', () => {
  const T0 = Date.parse('2026-10-02T00:00:00Z');
  const URGENT = new Set(['superchat', 'super_sticker', 'pinned']);
  const row = (actionId: string, eventType = 'owner_message') => ({ actionId, eventType }) as NewChatEvent;
  const counters = (total: number): ChatSnapshot => ({
    aggregate: { totalMessagesSeen: total, uniqueChattersSeen: Math.min(total, 1), peakMessagesPerMinute: total, scTotalsByCurrency: {} },
    lastEventTs: null,
  });
  const policy = (over: Partial<ChatFlushPolicy> = {}): ChatFlushPolicy => ({
    urgent: (r) => URGENT.has(r.eventType),
    urgentMaxDelayMs: 0,
    eventMaxDelayMs: 30_000,
    heartbeatMs: 300_000,
    visible: (s) => s.aggregate.totalMessagesSeen > 0 || s.aggregate.uniqueChattersSeen > 0 || s.aggregate.peakMessagesPerMinute > 0,
    ...over,
  });
  /** The flusher's age clock (monotonic in production). `at` moves it and the wall clock together. */
  let mono = 0;
  const clock = () => mono;
  const at = (ms: number) => { mono = ms; vi.setSystemTime(T0 + ms); };
  /** Moves the two clocks independently: a host wall-clock step leaves the age clock alone. */
  const step = (monoMs: number, wallMs: number) => { mono = monoMs; vi.setSystemTime(T0 + wallMs); };
  const flusher = (current: () => ChatSnapshot, persist: ReturnType<typeof vi.fn>, over: Partial<ChatFlushPolicy> = {}) =>
    createChatFlusher(current, persist, 100, policy(over), clock);
  const ids = (persist: ReturnType<typeof vi.fn>) => persist.mock.calls.map(([rows]) => (rows as NewChatEvent[]).map((r) => r.actionId));

  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); mono = 0; vi.setSystemTime(T0); });
  afterEach(() => { vi.useRealTimers(); });

  it('writes a counter-only change on the first tick at or after the heartbeat, not before', async () => {
    let current = counters(1);
    const persist = vi.fn().mockResolvedValue(undefined);
    const writer = flusher(() => current, persist);
    await writer.flush();
    expect(persist).toHaveBeenCalledTimes(1);
    current = counters(2);
    let written: number | null = null;
    for (let t = 8_000; t <= 320_000 && written === null; t += 8_000) {
      at(t); await writer.tick();
      if (persist.mock.calls.length === 2) written = t;
    }
    expect(written).toBe(304_000);
    expect(persist.mock.calls[1]).toEqual([[], counters(2)]);
  });

  it('writes a presence flip on the next tick', async () => {
    let current = counters(0);
    const persist = vi.fn().mockResolvedValue(undefined);
    const writer = flusher(() => current, persist);
    at(8_000); await writer.tick();
    expect(persist).not.toHaveBeenCalled();
    at(9_000);
    current = counters(1);
    at(16_000); await writer.tick();
    expect(persist.mock.calls).toEqual([[[], counters(1)]]);
  });

  it('writes a non-paid row on the first tick at least 30 seconds after it arrived', async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const writer = flusher(() => counters(1), persist);
    at(1_000);
    writer.add(row('plain'));
    for (const t of [8_000, 16_000, 24_000]) { at(t); await writer.tick(); }
    expect(persist).not.toHaveBeenCalled();
    at(32_000); await writer.tick();
    expect(ids(persist)).toEqual([['plain']]);
    expect(writer.size).toBe(0);
  });

  it('writes a paid row on the next tick together with the rows pending before it', async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const writer = flusher(() => counters(1), persist);
    at(1_000);
    writer.add(row('plain'));
    at(2_000);
    writer.add(row('paid', 'superchat'));
    at(8_000); await writer.tick();
    expect(ids(persist)).toEqual([['plain', 'paid']]);
    for (const type of ['super_sticker', 'pinned']) {
      at(9_000);
      writer.add(row(type, type));
      at(16_000); await writer.tick();
    }
    expect(ids(persist)).toEqual([['plain', 'paid'], ['super_sticker'], ['pinned']]);
  });

  it('keeps flush() forced whatever the policy says', async () => {
    let current = counters(1);
    const persist = vi.fn().mockResolvedValue(undefined);
    const writer = flusher(() => current, persist);
    at(1_000);
    writer.add(row('plain'));
    at(2_000);
    await writer.flush();
    expect(ids(persist)).toEqual([['plain']]);
    current = counters(2);
    await writer.flush();
    expect(persist.mock.calls[1]).toEqual([[], counters(2)]);
  });

  it('starts nothing when a tick finds a write in flight', async () => {
    const hold = deferred();
    const persist = vi.fn().mockImplementationOnce(() => hold.promise).mockResolvedValue(undefined);
    const writer = flusher(() => counters(1), persist);
    writer.add(row('first', 'superchat'));
    at(8_000);
    const first = writer.tick();
    writer.add(row('second', 'superchat'));
    at(16_000); await writer.tick();
    expect(persist).toHaveBeenCalledTimes(1);
    hold.resolve();
    await first;
    expect(writer.size).toBe(1);
    at(24_000); await writer.tick();
    expect(ids(persist)).toEqual([['first'], ['second']]);
  });

  it('keeps the rows and their clocks after a failed write', async () => {
    const persist = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const writer = flusher(() => counters(1), persist);
    at(1_000);
    writer.add(row('plain'));
    at(32_000);
    await expect(writer.tick()).rejects.toThrow('offline');
    expect(writer.size).toBe(1);
    // The row is still overdue: the next tick writes it at once, not 30 s later.
    at(40_000); await writer.tick();
    expect(ids(persist)).toEqual([['plain'], ['plain']]);
    expect(writer.size).toBe(0);
  });

  // The production age clock is monotonic; this guards an injected or faulty one.
  it('treats a backwards step of the age clock as due rather than holding paid rows, rows or the heartbeat', async () => {
    let current = counters(1);
    const persist = vi.fn().mockResolvedValue(undefined);
    const writer = flusher(() => current, persist);
    at(600_000);
    writer.add(row('paid', 'superchat'));
    at(8_000); await writer.tick(); // the age clock stepped back ~10 minutes
    expect(ids(persist)).toEqual([['paid']]);
    at(600_000);
    writer.add(row('plain'));
    at(16_000); await writer.tick();
    expect(ids(persist)).toEqual([['paid'], ['plain']]);
    current = counters(2);
    at(900_000);
    await writer.flush();
    current = counters(3);
    at(24_000); await writer.tick();
    expect(persist).toHaveBeenCalledTimes(4);
    expect(persist.mock.calls[3]).toEqual([[], counters(3)]);
  });

  // Review round 1, finding 3: ages were wall-clock times, so a partial
  // backward step (still after the arrival or the last write) postponed writes.
  it('writes a non-paid row 30 s after arrival on the age clock when the wall clock steps back 16 s', async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const writer = flusher(() => counters(1), persist);
    writer.add(row('plain')); // age clock 0, wall clock 0
    let written: number | null = null;
    for (let t = 8_000; t <= 64_000 && written === null; t += 8_000) {
      // At 25 s the host wall clock steps back 16 s: still after the arrival.
      step(t, t < 25_000 ? t : t - 16_000);
      await writer.tick();
      if (persist.mock.calls.length === 1) written = t;
    }
    expect(written).toBe(32_000);
    expect(ids(persist)).toEqual([['plain']]);
  });

  it('times the heartbeat from the last write on the age clock when the wall clock steps back 16 s', async () => {
    let current = counters(1);
    const persist = vi.fn().mockResolvedValue(undefined);
    const writer = flusher(() => current, persist);
    await writer.flush(); // age clock 0, wall clock 0
    current = counters(2);
    let written: number | null = null;
    for (let t = 8_000; t <= 336_000 && written === null; t += 8_000) {
      step(t, t < 25_000 ? t : t - 16_000);
      await writer.tick();
      if (persist.mock.calls.length === 2) written = t;
    }
    expect(written).toBe(304_000);
    expect(persist.mock.calls[1]).toEqual([[], counters(2)]);
  });

  it('reproduces the forced flush exactly when every delay is zero, including joins of an in-flight write', async () => {
    const script = async (drive: (w: ReturnType<typeof createChatFlusher>) => Promise<void>) => {
      const hold = deferred();
      let current = counters(1);
      const calls: unknown[] = [];
      const writer = createChatFlusher(() => current, async (rows, state) => {
        calls.push([rows.map((r) => r.actionId), state]);
        if (calls.length === 3) await hold.promise;
      }, 2, policy({ urgentMaxDelayMs: 0, eventMaxDelayMs: 0, heartbeatMs: 0 }));
      writer.add(row('a'));
      await drive(writer);
      current = counters(2);
      await drive(writer);
      await drive(writer);
      writer.add(row('b')); writer.add(row('c')); writer.add(row('d'));
      const overlapping = drive(writer);
      writer.add(row('e'));
      current = counters(3);
      const joined = drive(writer);
      hold.resolve();
      await Promise.all([overlapping, joined]);
      await drive(writer);
      return { calls, size: writer.size };
    };
    const forced = await script((w) => w.flush());
    const ticked = await script((w) => w.tick());
    expect(ticked).toEqual(forced);
    expect(forced.size).toBe(0);
  });
});
