/**
 * Tests for ChatIngestPool's task lifecycle — specifically that a stream
 * whose ingest task dies while the stream is STILL LIVE gets its slot back
 * and is resubscribed.
 *
 * Regression context (2026-07-30): masterchat throws out of `iterate()` when
 * it meets an unparseable chat action. The pool used to keep the dead task in
 * its map ("reconcile owns the lifecycle"), but reconcile only deletes an
 * entry once the stream leaves the live set — so a crash mid-stream left the
 * stream blind for its whole remaining runtime AND permanently spent one of
 * the MAX_CONCURRENT_INGESTS slots. 11 streams / ~19h of blind live chat in
 * the 7 days to 2026-07-30.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The pool imports ingestStream and db at module load; stub both before
// importing it so nothing opens a real Postgres connection or hits YouTube.
const ingestMock = vi.fn();
vi.mock('./ingest', () => ({
  ingestStream: (...args: unknown[]) => ingestMock(...args),
}));

const executeMock = vi.fn();
vi.mock('../db', () => ({
  db: () => ({ execute: executeMock }),
}));

vi.mock('../log', () => ({
  log: {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  },
  sleep: () => Promise.resolve(),
}));

import { ChatIngestPool } from './pool';

const STREAM = {
  id: 'stream-1',
  platform_video_id: 'vid1',
  youtube_channel_id: 'UC1',
  actual_start_at: new Date('2026-07-30T00:00:00Z'),
};

/** Minimal RosterCache stand-in — the pool only forwards it to ingestStream. */
const rosterStub = { lookup: () => null } as unknown as import('./roster-cache').RosterCache;

/** Let queued microtasks (the task's .catch/.finally chain) settle. */
const drain = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  ingestMock.mockReset();
  executeMock.mockReset();
  // Every reconcile() sees the same single live stream.
  executeMock.mockResolvedValue([STREAM]);
});

describe('ChatIngestPool task lifecycle', () => {
  it('releases the slot and resubscribes after the ingest task crashes', async () => {
    // First subscribe rejects (masterchat parse crash); later ones hang so we
    // can observe the pool holding exactly one live task.
    ingestMock
      .mockRejectedValueOnce(new Error('Unrecognized content type found in parseAddBanner'))
      .mockReturnValue(new Promise(() => {}));

    const pool = new ChatIngestPool(rosterStub, new AbortController().signal);

    await pool.reconcile();
    expect(ingestMock).toHaveBeenCalledTimes(1);

    // The rejection propagates through .catch().finally() — after which the
    // dead task must no longer occupy a slot.
    await drain();
    expect(pool.size()).toBe(0);

    // Cooldown suppresses an immediate retry (reconcile runs every 30s and we
    // don't want to spin on a stream that fails instantly every time).
    await pool.reconcile();
    expect(ingestMock).toHaveBeenCalledTimes(1);

    // Once the cooldown expires the stream is picked back up. Before the fix
    // this second call never happened for the life of the stream.
    // Advance the clock the pool reads (default cooldown is 120s) rather than
    // touching global timers, so the assertion can't pass for the wrong reason.
    const realNow = Date.now;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 130_000);
    try {
      await pool.reconcile();
      expect(ingestMock).toHaveBeenCalledTimes(2);
      expect(pool.size()).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not resubscribe a stream we deliberately unsubscribed', async () => {
    ingestMock.mockReturnValue(new Promise(() => {}));
    const pool = new ChatIngestPool(rosterStub, new AbortController().signal);

    await pool.reconcile();
    expect(pool.size()).toBe(1);

    // Stream is no longer live → teardown aborts it and drops the entry.
    executeMock.mockResolvedValue([]);
    await pool.reconcile();
    await drain();
    expect(pool.size()).toBe(0);

    // It must not come back, and the cooldown bookkeeping for it is dropped
    // so the map doesn't grow one entry per stream ever ingested.
    await pool.reconcile();
    expect(ingestMock).toHaveBeenCalledTimes(1);
  });

  it('keeps holding the slot while the ingest task is still running', async () => {
    ingestMock.mockReturnValue(new Promise(() => {}));
    const pool = new ChatIngestPool(rosterStub, new AbortController().signal);

    await pool.reconcile();
    await drain();
    expect(pool.size()).toBe(1);

    // A healthy long-running ingest must not be double-subscribed.
    await pool.reconcile();
    expect(ingestMock).toHaveBeenCalledTimes(1);
    expect(pool.size()).toBe(1);
  });
});


// Pending final writes need isolated scheduling control; the D1 integration
// suite separately exercises the actual ingest/parser/store path.
describe('ChatIngestPool owns unsubscribed drains', () => {
  it('blocks resubscribe and keeps shutdown pending until an unsubscribed task settles', async () => {
    let finish!: () => void;
    ingestMock.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    const pool = new ChatIngestPool(rosterStub, new AbortController().signal);
    await pool.reconcile();
    executeMock.mockResolvedValue([]);
    await pool.reconcile();
    expect(pool.size()).toBe(0);
    expect(pool.activeIds().has(STREAM.id)).toBe(true);
    executeMock.mockResolvedValue([STREAM]);
    await pool.reconcile();
    expect(ingestMock).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stopping = pool.shutdown().then(() => { stopped = true; });
    await drain();
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(pool.activeIds().size).toBe(0);
    await pool.reconcile();
    expect(ingestMock).toHaveBeenCalledTimes(1);
  });

  it('does not subscribe after parent abort while the selection is pending', async () => {
    let selected!: (rows: typeof STREAM[]) => void;
    executeMock.mockReturnValue(new Promise((resolve) => { selected = resolve; }));
    const control = new AbortController();
    const pool = new ChatIngestPool(rosterStub, control.signal);
    const pending = pool.reconcile();
    control.abort();
    selected([STREAM]);
    await pending;
    expect(ingestMock).not.toHaveBeenCalled();
    await pool.shutdown();
  });

  it('does not subscribe after shutdown while the selection is pending', async () => {
    let selected!: (rows: typeof STREAM[]) => void;
    executeMock.mockReturnValue(new Promise((resolve) => { selected = resolve; }));
    const pool = new ChatIngestPool(rosterStub, new AbortController().signal);
    const pending = pool.reconcile();
    await pool.shutdown();
    selected([STREAM]);
    await pending;
    expect(ingestMock).not.toHaveBeenCalled();
  });
});
