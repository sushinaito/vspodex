/**
 * Tests for ingestStream's rebuild-and-resume loop.
 *
 * Regression context (2026-07-30): masterchat throws out of `iterate()` on a
 * chat action it can't parse — in prod that's
 * `parseAddBannerToLiveChatCommand`, `Invalid duration:` and
 * `Cannot read properties of undefined (reading 'length')`. A thrown async
 * generator can't be resumed, so the session used to end there and the stream
 * went un-ingested for the rest of its runtime. We now rebuild the client and
 * carry on; only a terminal error (chat disabled, members-only, …) stops us.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DisabledChatError } from 'masterchat';

/**
 * Per-attempt behaviour queue. Each entry is what that construction of the
 * Masterchat client should do: yield some actions then finish, or throw.
 */
type Attempt = (
  | { yields: unknown[][]; then?: undefined }
  | { yields?: undefined; then: 'throw'; error: unknown }
  | { yields: unknown[][]; then: 'throw'; error: unknown }
) & { beforePage?: (page: number) => Promise<void> };

let attempts: Attempt[] = [];
let constructed = 0;
const stopMock = vi.fn();

vi.mock('masterchat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('masterchat')>();
  return {
    ...actual,
    Masterchat: class {
      constructor() {
        constructed += 1;
      }
      stop = stopMock;
      async *iterate() {
        const plan = attempts[constructed - 1];
        if (!plan) return;
        for (const [page, actions] of (plan.yields ?? []).entries()) {
          await plan.beforePage?.(page);
          yield { actions };
        }
        if (plan.then === 'throw') throw plan.error;
      }
    },
  };
});

// Collect persisted rows instead of writing to Postgres. The ingest module
// keeps SQL correctness in persistence.postgres.integration.ts; this suite
// exercises the ingest lifecycle at the persistence boundary.
const insertedRows: unknown[][] = [];
const updates: Record<string, unknown>[] = [];
const writeFailure = vi.hoisted(() => vi.fn());
vi.mock('../db', () => ({
  db: () => ({
    execute: (statement: { rows: unknown[]; state: Record<string, unknown> }) => {
      writeFailure();
      insertedRows.push(statement.rows);
      updates.push(statement.state);
      return Promise.resolve();
    },
    insert: () => ({
      values: (rows: unknown[]) => ({
        onConflictDoNothing: () => ({
          returning: () => {
            insertedRows.push(rows);
            return Promise.resolve(rows.map((_, i) => ({ id: `row-${i}` })));
          },
        }),
        onConflictDoUpdate: () => Promise.resolve(),
      }),
    }),
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: () => {
          updates.push(patch);
          return Promise.resolve();
        },
      }),
    }),
  }),
}));

vi.mock('./persistence', () => ({
  chatFlushStatement: (_db: unknown, _stream: string, rows: unknown[], state: Record<string, unknown>) => ({ rows, state }),
}));

// The rebuild backoff; a test may run work "during" it.
const backoff = vi.hoisted(() => ({ during: null as null | (() => Promise<void>) }));
vi.mock('../log', () => ({
  log: {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  },
  sleep: () => backoff.during?.() ?? Promise.resolve(),
}));

import { ingestStream } from './ingest';
import { ChatStorageOutcomeUnknownError, type ChatStore } from './store';

/** A minimal superchat action the real filter will turn into a chat_event. */
function scAction(id: string) {
  return {
    type: 'addSuperChatItemAction',
    id,
    authorChannelId: 'UCviewer',
    authorName: 'viewer',
    authorPhoto: null,
    message: [{ text: 'thanks' }],
    amount: 1000,
    currency: 'JPY',
    bodyBackgroundColor: 0xff112233,
    timestamp: new Date('2026-07-30T00:05:00Z'),
  };
}

const baseOpts = () => ({
  streamId: 'stream-1',
  videoId: 'vid1',
  youtubeChannelId: 'UChost',
  actualStartAt: new Date('2026-07-30T00:00:00Z'),
  mode: 'live' as const,
  rosterCache: { lookup: () => null } as unknown as import('./roster-cache').RosterCache,
  signal: new AbortController().signal,
});

/** Final status written to chat_ingest_state. */
const finalStatus = () =>
  [...updates].reverse().find((u) => typeof u.status === 'string')?.status;

const persistedActionIds = () =>
  insertedRows.flat().map((r) => (r as { actionId: string }).actionId);

beforeEach(() => {
  // Collapse the real 2s/4s/8s/16s rebuild backoff so the retry-budget test
  // doesn't spend 30s of wall clock waiting.
  process.env.CHAT_ITERATE_RETRY_BASE_MS = '1';
  attempts = [];
  constructed = 0;
  insertedRows.length = 0;
  updates.length = 0;
  stopMock.mockReset();
  writeFailure.mockReset();
  backoff.during = null;
});

describe('ingestStream rebuild-and-resume', () => {
  it('rebuilds the client after an unparseable action and keeps ingesting', async () => {
    attempts = [
      // Attempt 1: one SC lands, then masterchat chokes on a banner.
      {
        yields: [[scAction('sc-before')]],
        then: 'throw',
        error: new Error(
          '[action required] Unrecognized content type found in parseAddBannerToLiveChatCommand',
        ),
      },
      // Attempt 2: fresh client, more chat, then the stream ends cleanly.
      { yields: [[scAction('sc-after')]] },
    ];

    await ingestStream(baseOpts());

    expect(constructed).toBe(2);
    // Both the pre-crash and post-crash superchats are persisted. Before the
    // fix, 'sc-after' (and everything else until the stream ended) was lost.
    expect(persistedActionIds()).toEqual(['sc-before', 'sc-after']);
    // A recovered session is a success, not an error.
    expect(finalStatus()).toBe('completed');
  });

  it('gives up after MAX_ITERATE_ATTEMPTS and records the error', async () => {
    const err = new Error('Invalid duration: ');
    attempts = Array.from({ length: 8 }, () => ({ then: 'throw' as const, error: err }));

    await ingestStream(baseOpts());

    // 5 attempts, then the session is marked failed rather than retrying forever.
    expect(constructed).toBe(5);
    expect(finalStatus()).toBe('error');
  });

  it('does not retry a terminal error like chat being disabled', async () => {
    attempts = [{ then: 'throw', error: new DisabledChatError('Chat is disabled') }];

    await ingestStream(baseOpts());

    // Retrying a disabled chat with a fresh client can never help.
    expect(constructed).toBe(1);
    expect(finalStatus()).toBe('skipped');
  });

  it('stops retrying once the pool aborts the task', async () => {
    const ctrl = new AbortController();
    attempts = Array.from({ length: 8 }, () => ({
      then: 'throw' as const,
      error: new Error('Cannot read properties of undefined (reading \'length\')'),
    }));

    const opts = { ...baseOpts(), signal: ctrl.signal };
    ctrl.abort();
    await ingestStream(opts);

    // Aborted before/at the first failure — we must not burn the retry budget,
    // and an operator-initiated teardown isn't an ingest 'error'.
    expect(constructed).toBeLessThanOrEqual(1);
    expect(finalStatus()).toBe('completed');
  });
});


describe('ingest persistence failures', () => {
  it('retries a failed final insert with the same events instead of clearing them', async () => {
    attempts = [{ yields: [[scAction('retained')]] }];
    writeFailure.mockImplementationOnce(() => { throw new Error('database timeout'); });
    await ingestStream(baseOpts());
    expect(persistedActionIds()).toEqual(['retained']);
    // It reports the interrupted flush honestly even when the final retry succeeds.
    expect(finalStatus()).toBe('error');
  });

  it('does not disguise an unconfirmed final batch as a skipped provider error', async () => {
    attempts = [{ yields: [[scAction('unconfirmed')]], then: 'throw', error: new DisabledChatError('disabled') }];
    writeFailure.mockImplementation(() => { throw new Error('database unavailable'); });
    await ingestStream(baseOpts());
    expect(finalStatus()).toBe('error');
    expect(persistedActionIds()).toEqual([]);
    expect(writeFailure).toHaveBeenCalledTimes(1);
  });
});

describe('native unknown flush outcome during the rebuild backoff', () => {
  // docs/agent-context/d1_chat_unknown_outcome_recovery_gap.md, route 2: the
  // recovery flush after a provider crash is refused before dispatch (a
  // definite error the loop swallows), then a periodic flush during the
  // backoff has an unknown outcome. The loop must stop before it builds
  // another client: one client, no rebuilt read, quarantined in error.
  it('stops before building another client and quarantines the stream', async () => {
    attempts = [
      { yields: [[scAction('sc-before')]], then: 'throw', error: new Error('Invalid duration: ') },
      { yields: [[scAction('sc-after')]] },
    ];
    const calls: string[] = [];
    let flushes = 0;
    let periodic: (() => void) | null = null;
    let unknownSettled: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => { unknownSettled = resolve; });
    const store: ChatStore = {
      storage: 'd1',
      active: async () => { calls.push('active'); },
      finish: async (_id, status) => { calls.push('finish:' + status); },
      flush: async () => {
        flushes += 1;
        calls.push('flush');
        if (flushes === 1) throw new Error('Invalid chat text');
        setImmediate(unknownSettled);
        throw new ChatStorageOutcomeUnknownError(new Error('lost periodic acknowledgement'));
      },
      quarantine: async () => { calls.push('quarantine'); },
      persistEvents: async () => 0,
      roster: async () => [],
      live: async () => [],
      dormant: async () => [],
      heal: async () => undefined,
      healOrphans: async () => [],
      archived: async () => [],
    };
    const rosterCache = { lookup: () => null, usesStore: (s: ChatStore) => s === store } as unknown as import('./roster-cache').RosterCache;
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => {
      periodic = fn;
      return 0 as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval);
    backoff.during = async () => { periodic?.(); await settled; };
    try {
      await ingestStream({ ...baseOpts(), mode: 'replay', rosterCache, store });
    } finally {
      interval.mockRestore();
    }
    expect(constructed).toBe(1);
    expect(flushes).toBe(2);
    expect(calls).toEqual(['active', 'flush', 'flush', 'quarantine']);
  });
});

describe('chat flush cadence', () => {
  const T0 = Date.parse('2026-07-30T00:05:00Z');
  const TICK = 8_000;
  const chat = (id: string, at: number, moderator = true) => ({
    type: 'addChatItemAction',
    id,
    authorChannelId: moderator ? 'UCmoderator' : `UCviewer-${id}`,
    authorName: moderator ? 'moderator' : 'viewer',
    authorPhoto: null,
    isOwner: false,
    isModerator: moderator,
    isVerified: false,
    message: [{ text: 'hello' }],
    timestamp: new Date(at),
  });
  const ENV = ['CHAT_URGENT_FLUSH_MAX_DELAY_MS', 'CHAT_EVENT_FLUSH_MAX_DELAY_MS', 'CHAT_AGGREGATE_HEARTBEAT_MS'] as const;
  const saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));

  beforeEach(() => {
    for (const name of ENV) delete process.env[name];
    // The flusher ages rows on performance.now(); both clocks advance together.
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
    for (const name of ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  /** One native session; the 8 s timer fires before every page after the first. */
  async function session(pages: unknown[][], flushImpl?: (calls: number) => Promise<void>) {
    const flushes: Array<{ at: number; ids: string[] }> = [];
    const calls: string[] = [];
    let periodic: (() => void) | null = null;
    let periodicMs: number | null = null;
    const store: ChatStore = {
      storage: 'd1',
      active: async () => { calls.push('active'); },
      finish: async (_id, status) => { calls.push('finish:' + status); },
      flush: async (_id, rows) => {
        flushes.push({ at: Date.now(), ids: rows.map((r) => r.actionId) });
        calls.push('flush');
        await flushImpl?.(flushes.length);
      },
      quarantine: async () => { calls.push('quarantine'); },
      persistEvents: async () => 0,
      roster: async () => [],
      live: async () => [],
      dormant: async () => [],
      heal: async () => undefined,
      healOrphans: async () => [],
      archived: async () => [],
    };
    const rosterCache = { lookup: () => null, usesStore: (s: ChatStore) => s === store } as unknown as import('./roster-cache').RosterCache;
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      periodic = fn;
      periodicMs = ms ?? null;
      return 0 as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval);
    attempts = [{
      yields: pages,
      beforePage: async (page) => {
        if (page === 0) return;
        vi.advanceTimersByTime(T0 + page * TICK - Date.now());
        periodic?.();
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      },
    }];
    try {
      await ingestStream({ ...baseOpts(), rosterCache, store });
    } finally {
      interval.mockRestore();
    }
    return { flushes, calls, periodicMs };
  }

  /** Ten minutes of moderator chat: one stored row and one counted viewer per 8 s page. */
  const tenMinutes = () => Array.from({ length: 76 }, (_, page) => [
    chat(`mod-${page}`, T0 + page * TICK + 1),
    chat(`viewer-${page}`, T0 + page * TICK + 2, false),
  ]);

  it('keeps the 8 second timer', async () => {
    const { periodicMs } = await session([[chat('mod', T0 + 1)]]);
    expect(periodicMs).toBe(8_000);
  });

  it('ten minutes of non-paid chat make at most 22 store flushes instead of one per tick', async () => {
    const { flushes, calls } = await session(tenMinutes());
    expect(flushes.length).toBeLessThanOrEqual(22);
    expect(flushes.flatMap((f) => f.ids).filter((id) => id.startsWith('mod-'))).toHaveLength(76);
    expect(calls.at(-1)).toBe('finish:completed');
  });

  it('every row still lands within its delay: non-paid rows within 30 s plus one tick', async () => {
    const { flushes } = await session(tenMinutes());
    // The forced final flush included: it may carry only rows not yet due, so
    // an age clock that failed to advance (all rows left to the end) fails here.
    for (const flush of flushes) {
      for (const id of flush.ids.filter((x) => x.startsWith('mod-'))) {
        const arrived = T0 + Number(id.slice(4)) * TICK;
        expect(flush.at - arrived).toBeLessThan(30_000 + TICK);
      }
    }
  });

  it('the off switches restore one flush per tick', async () => {
    process.env.CHAT_EVENT_FLUSH_MAX_DELAY_MS = '0';
    process.env.CHAT_AGGREGATE_HEARTBEAT_MS = '0';
    const { flushes } = await session(tenMinutes());
    // 75 timer flushes and the forced final flush, exactly as before the policy.
    expect(flushes).toHaveLength(76);
  });

  it('writes a paid row within 8 seconds', async () => {
    const { flushes } = await session([
      [chat('mod-0', T0 + 1)],
      [chat('mod-1', T0 + TICK + 1)],
      [scAction('paid')],
      [],
    ]);
    const paid = flushes.find((f) => f.ids.includes('paid'));
    expect(paid).toBeDefined();
    expect(paid!.at - (T0 + 2 * TICK)).toBeLessThanOrEqual(TICK);
    expect(paid!.ids).toEqual(['mod-1', 'paid']);
  });

  it('an unknown outcome from a tick quarantines exactly once and sends no later flush', async () => {
    const { calls } = await session(
      [[scAction('paid')], [chat('mod-1', T0 + TICK + 1)], [chat('mod-2', T0 + 2 * TICK + 1)]],
      async () => { throw new ChatStorageOutcomeUnknownError(new Error('lost tick acknowledgement')); },
    );
    expect(calls).toEqual(['active', 'flush', 'quarantine']);
  });
});
