/**
 * Tests for the freechat presence sweep — the low-cost replacement for
 * holding a continuous get_live_chat poller open on every dormant フリチャ.
 *
 * The interesting behaviours are the promotion rules (fresh-and-inserted,
 * not merely inserted: a first-ever sweep of a room persists its historical
 * page and must NOT promote) and the dead-list (a terminal masterchat error
 * benches the room instead of being retried every sweep).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

const persistEventsMock = vi.fn();
// Partial mock: the sweep shares `isTerminalIngestError` with the continuous
// ingest path, and this suite exercises the real predicate against the mocked
// masterchat error classes below. Only the write is stubbed.
vi.mock('./ingest', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ingest')>()),
  persistEvents: (...args: unknown[]) => persistEventsMock(...args),
}));

const filterActionMock = vi.fn();
vi.mock('./filter', () => ({
  filterAction: (...args: unknown[]) => filterActionMock(...args),
}));

const fetchMock = vi.fn();
vi.mock('masterchat', () => {
  class DisabledChatError extends Error {}
  class MembersOnlyError extends Error {}
  class NoPermissionError extends Error {}
  class NoStreamRecordingError extends Error {}
  class UnavailableError extends Error {}
  class AccessDeniedError extends Error {}
  return {
    Masterchat: class {
      fetch(...args: unknown[]) {
        return fetchMock(...args);
      }
    },
    DisabledChatError,
    MembersOnlyError,
    NoPermissionError,
    NoStreamRecordingError,
    UnavailableError,
    AccessDeniedError,
  };
});

import { createFreechatSweep } from './freechat-sweep';
import { log } from '../log';
import type { ChatStore } from './store';
import { DisabledChatError } from 'masterchat';

const ROOM = {
  id: 'room-1',
  platform_video_id: 'vid1',
  youtube_channel_id: 'UC1',
  actual_start_at: null,
  ingest_status: null as string | null,
};

/**
 * Walks a drizzle `sql\`...\`` template's `queryChunks` tree and returns the
 * concatenation of every embedded literal string — enough to assert that a
 * clause made it into the statement, without reconstructing bindings.
 */
function flattenSqlText(query: unknown): string {
  const out: string[] = [];
  const visit = (node: unknown): void => {
    if (node == null) return;
    if (typeof node === 'string') {
      out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      if (Array.isArray(obj.value)) {
        for (const v of obj.value) {
          if (typeof v === 'string') out.push(v);
        }
      }
      if (Array.isArray(obj.queryChunks)) visit(obj.queryChunks);
    }
  };
  visit(query);
  return out.join('');
}

/** Every `db().execute` call this test made whose statement is an UPDATE. */
function healCalls(): string[] {
  return executeMock.mock.calls
    .map((call) => flattenSqlText(call[0]))
    .filter((text) => /^\s*UPDATE chat_ingest_state/.test(text));
}

/**
 * Route the candidate SELECT to `rows` and every other statement (the heal
 * UPDATE) to an empty result, mirroring what postgres-js returns for an
 * UPDATE without RETURNING.
 */
function serveRooms(rows: unknown[]) {
  executeMock.mockImplementation((query: unknown) =>
    Promise.resolve(/^\s*SELECT/.test(flattenSqlText(query)) ? rows : []),
  );
}

const rosterStub = {
  lookup: () => null,
} as unknown as import('./roster-cache').RosterCache;

const signal = new AbortController().signal;

function makeEvent(tsEmitted: Date) {
  return { streamId: ROOM.id, actionId: `a-${tsEmitted.getTime()}`, tsEmitted };
}

beforeEach(() => {
  executeMock.mockReset();
  persistEventsMock.mockReset();
  filterActionMock.mockReset();
  fetchMock.mockReset();
  executeMock.mockResolvedValue([ROOM]);
  fetchMock.mockResolvedValue({ actions: [{ type: 'addChatItemAction' }] });
});

describe('freechat sweep', () => {
  it('persists filtered events and promotes on a fresh insert', async () => {
    const onActivity = vi.fn();
    filterActionMock.mockReturnValue(makeEvent(new Date()));
    persistEventsMock.mockResolvedValue(1);

    const sweep = createFreechatSweep({ rosterCache: rosterStub, onActivity });
    const res = await sweep.sweepOnce(signal);

    expect(persistEventsMock).toHaveBeenCalledTimes(1);
    expect(onActivity).toHaveBeenCalledWith(ROOM.id);
    expect(res).toMatchObject({ swept: 1, eventsPersisted: 1, promoted: 1 });
  });

  it('does not promote when the page was all duplicates (persisted=0)', async () => {
    const onActivity = vi.fn();
    filterActionMock.mockReturnValue(makeEvent(new Date()));
    persistEventsMock.mockResolvedValue(0);

    const sweep = createFreechatSweep({ rosterCache: rosterStub, onActivity });
    const res = await sweep.sweepOnce(signal);

    expect(onActivity).not.toHaveBeenCalled();
    expect(res.promoted).toBe(0);
  });

  it('does not promote a first-ever sweep of stale history', async () => {
    const onActivity = vi.fn();
    // Inserted rows, but the newest is 3 days old — history, not activity.
    filterActionMock.mockReturnValue(
      makeEvent(new Date(Date.now() - 3 * 24 * 60 * 60_000)),
    );
    persistEventsMock.mockResolvedValue(5);

    const sweep = createFreechatSweep({ rosterCache: rosterStub, onActivity });
    const res = await sweep.sweepOnce(signal);

    expect(onActivity).not.toHaveBeenCalled();
    expect(res).toMatchObject({ swept: 1, eventsPersisted: 5, promoted: 0 });
  });

  it('benches a room on a terminal error and skips it next sweep', async () => {
    const onActivity = vi.fn();
    fetchMock.mockRejectedValue(new DisabledChatError('chat disabled'));

    const sweep = createFreechatSweep({ rosterCache: rosterStub, onActivity });
    const first = await sweep.sweepOnce(signal);
    expect(first.deadListed).toBe(1);

    fetchMock.mockClear();
    const second = await sweep.sweepOnce(signal);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(second.swept).toBe(0);
  });

  it('retries a transiently-failing room on the next sweep', async () => {
    const onActivity = vi.fn();
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    const sweep = createFreechatSweep({ rosterCache: rosterStub, onActivity });

    const first = await sweep.sweepOnce(signal);
    expect(first).toMatchObject({ swept: 0, deadListed: 0 });

    filterActionMock.mockReturnValue(null);
    fetchMock.mockResolvedValue({ actions: [] });
    persistEventsMock.mockResolvedValue(0);
    const second = await sweep.sweepOnce(signal);
    expect(second.swept).toBe(1);
  });

  it('skips rooms in the excluded (promoted) set', async () => {
    const onActivity = vi.fn();
    const sweep = createFreechatSweep({
      rosterCache: rosterStub,
      onActivity,
      getExcludedIds: () => new Set([ROOM.id]),
    });

    const res = await sweep.sweepOnce(signal);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.swept).toBe(0);
  });

  it('stops early when the signal aborts', async () => {
    const onActivity = vi.fn();
    executeMock.mockResolvedValue([
      ROOM,
      { ...ROOM, id: 'room-2', platform_video_id: 'vid2' },
    ]);
    const ac = new AbortController();
    fetchMock.mockImplementation(() => {
      ac.abort();
      return Promise.resolve({ actions: [] });
    });
    filterActionMock.mockReturnValue(null);
    persistEventsMock.mockResolvedValue(0);

    const sweep = createFreechatSweep({ rosterCache: rosterStub, onActivity });
    const res = await sweep.sweepOnce(ac.signal);

    // First room completes (abort lands after its fetch), second is skipped.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.swept).toBe(1);
  });

  it('skips rooms the pool is currently ingesting', async () => {
    const onActivity = vi.fn();
    const sweep = createFreechatSweep({
      rosterCache: rosterStub,
      onActivity,
      getActiveIngestIds: () => new Set([ROOM.id]),
    });

    const res = await sweep.sweepOnce(signal);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.swept).toBe(0);
  });
});

describe('freechat sweep: candidate query', () => {
  it("re-admits 'skipped' rooms once their verdict is older than 6h", async () => {
    // A transient 403 / DisabledChat during a continuous session lands the
    // row in 'skipped'. A フリチャ's far-future scheduled_start_at means the
    // pool's near-window pass never re-probes it, so the sweep must — with
    // the same 6h cooldown pool.ts uses, not a permanent exclusion.
    filterActionMock.mockReturnValue(null);
    persistEventsMock.mockResolvedValue(0);
    const sweep = createFreechatSweep({ rosterCache: rosterStub, onActivity: vi.fn() });
    await sweep.sweepOnce(signal);

    const select = flattenSqlText(executeMock.mock.calls[0]?.[0]);
    expect(select).toMatch(/^\s*SELECT/);
    expect(select).toContain("cis.status <> 'skipped'");
    expect(select).toContain("cis.updated_at < NOW() - INTERVAL '6 hours'");
    // Belt and braces: the two must be alternatives, not a conjunction.
    expect(select).toMatch(
      /cis\.stream_id IS NULL\s+OR cis\.status <> 'skipped'\s+OR cis\.updated_at < NOW\(\) - INTERVAL '6 hours'/,
    );
    // The heal needs the status column alongside the room.
    expect(select).toContain('cis.status AS ingest_status');
  });
});

describe('freechat sweep: stale active-state heal', () => {
  beforeEach(() => {
    filterActionMock.mockReturnValue(null);
    persistEventsMock.mockResolvedValue(0);
    fetchMock.mockResolvedValue({ actions: [] });
  });

  it("heals a dormant room whose state row is still 'active'", async () => {
    serveRooms([{ ...ROOM, ingest_status: 'active' }]);
    const sweep = createFreechatSweep({
      rosterCache: rosterStub,
      onActivity: vi.fn(),
      getActiveIngestIds: () => new Set<string>(),
    });

    const res = await sweep.sweepOnce(signal);

    const heals = healCalls();
    expect(heals).toHaveLength(1);
    expect(heals[0]).toContain("SET status = 'completed'");
    // Compare-and-set: only an 'active' row may be rewritten.
    expect(heals[0]).toMatch(/WHERE stream_id = [\s\S]*::uuid\s+AND status = 'active'/);
    expect(res.healed).toBe(1);
    // Healing is in addition to the probe, not instead of it.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.swept).toBe(1);
  });

  it('never heals a room the pool has a running task for', async () => {
    // Even if the candidate query somehow returned it, the pool's task set
    // is authoritative: that row is genuinely active.
    serveRooms([{ ...ROOM, ingest_status: 'active' }]);
    const sweep = createFreechatSweep({
      rosterCache: rosterStub,
      onActivity: vi.fn(),
      getActiveIngestIds: () => new Set([ROOM.id]),
    });

    const res = await sweep.sweepOnce(signal);
    expect(healCalls()).toHaveLength(0);
    expect(res.healed).toBe(0);
  });

  it('never heals a promoted (excluded) room', async () => {
    // Promoted rooms are about to be, or are being, subscribed by the pool;
    // markStateActive owns that row.
    serveRooms([{ ...ROOM, ingest_status: 'active' }]);
    const sweep = createFreechatSweep({
      rosterCache: rosterStub,
      onActivity: vi.fn(),
      getExcludedIds: () => new Set([ROOM.id]),
    });

    const res = await sweep.sweepOnce(signal);
    expect(healCalls()).toHaveLength(0);
    expect(res.healed).toBe(0);
  });

  it.each(['completed', 'error', 'skipped', null])(
    'leaves a %s row alone',
    async (status) => {
      serveRooms([{ ...ROOM, ingest_status: status }]);
      const sweep = createFreechatSweep({ rosterCache: rosterStub, onActivity: vi.fn() });

      const res = await sweep.sweepOnce(signal);
      expect(healCalls()).toHaveLength(0);
      expect(res.healed).toBe(0);
      expect(res.swept).toBe(1);
    },
  );

  it('still probes the room when the heal itself fails', async () => {
    executeMock.mockImplementation((query: unknown) =>
      /^\s*SELECT/.test(flattenSqlText(query))
        ? Promise.resolve([{ ...ROOM, ingest_status: 'active' }])
        : Promise.reject(new Error('connection reset')),
    );
    const sweep = createFreechatSweep({ rosterCache: rosterStub, onActivity: vi.fn() });

    const res = await sweep.sweepOnce(signal);
    expect(res.healed).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.swept).toBe(1);
  });
});

// Native D1 only. Ended and hidden streams never reach the room loop, so one
// batched pass heals their orphan 'active' rows (84 rows on Oct 30). Failure
// modes: a running session healed because the pool's ids never reached the
// store; a failed pass blocking the probes; a count lost from `healed`.
describe('freechat sweep: orphan active-state heal (native D1)', () => {
  const nativeRoster = { lookup: () => null, usesStore: () => true } as unknown as import('./roster-cache').RosterCache;
  const nativeStore = (healOrphans: ChatStore['healOrphans'], rows = [ROOM]) => ({
    storage: 'd1',
    active: async () => undefined,
    finish: async () => undefined,
    flush: async () => undefined,
    quarantine: async () => undefined,
    persistEvents: async () => 0,
    roster: async () => [],
    live: async () => [],
    dormant: async () => rows,
    heal: async () => undefined,
    healOrphans,
    archived: async () => [],
  }) as unknown as ChatStore;

  beforeEach(() => {
    filterActionMock.mockReturnValue(null);
    persistEventsMock.mockResolvedValue(0);
    fetchMock.mockResolvedValue({ actions: [] });
  });

  it('calls the batched heal once per sweep with the active ids and adds its count', async () => {
    const healOrphans = vi.fn(async () => ['healed-1', 'healed-2', 'healed-3']);
    const sweep = createFreechatSweep({
      rosterCache: nativeRoster,
      onActivity: vi.fn(),
      getActiveIngestIds: () => new Set(['running-1', 'running-2']),
      store: nativeStore(healOrphans),
    });

    const res = await sweep.sweepOnce(signal);

    expect(healOrphans).toHaveBeenCalledTimes(1);
    expect(healOrphans).toHaveBeenCalledWith(['running-1', 'running-2'], signal);
    expect(res).toMatchObject({ healed: 3, swept: 1 });
    await sweep.sweepOnce(signal);
    expect(healOrphans).toHaveBeenCalledTimes(2);
  });

  it('adds the count to a dormant room healed in the loop', async () => {
    const sweep = createFreechatSweep({
      rosterCache: nativeRoster,
      onActivity: vi.fn(),
      store: nativeStore(async () => ['healed-1', 'healed-2'], [{ ...ROOM, ingest_status: 'active' }]),
    });

    const res = await sweep.sweepOnce(signal);
    expect(res.healed).toBe(3);
  });

  it('logs the count on success: the store named the ids before its write', async () => {
    const info = vi.spyOn(log, 'info');
    const sweep = createFreechatSweep({
      rosterCache: nativeRoster,
      onActivity: vi.fn(),
      store: nativeStore(async () => ['healed-1', 'healed-2']),
    });

    await sweep.sweepOnce(signal);
    expect(info).toHaveBeenCalledWith('chat.freechat: healed orphan active ingest states', { healed: 2 });
    info.mockRestore();
  });

  it('still probes the room when the batched heal fails, and warns', async () => {
    const warn = vi.spyOn(log, 'warn');
    const sweep = createFreechatSweep({
      rosterCache: nativeRoster,
      onActivity: vi.fn(),
      store: nativeStore(async () => { throw new Error('Unknown chat commit outcome'); }),
    });

    const res = await sweep.sweepOnce(signal);
    expect(res).toMatchObject({ healed: 0, swept: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('chat.freechat: orphan active-state heal failed', { error: 'Unknown chat commit outcome' });
    warn.mockRestore();
  });

  it('refuses a native store without the batched heal', () => {
    const store = nativeStore(async () => []);
    delete (store as { healOrphans?: unknown }).healOrphans;
    expect(() => createFreechatSweep({ rosterCache: nativeRoster, onActivity: vi.fn(), store })).toThrow(/complete native chat store/);
  });
});
