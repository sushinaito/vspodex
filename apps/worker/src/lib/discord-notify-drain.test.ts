/**
 * Delivery state-machine tests for drainNotifications.
 *
 * The payload rendering is covered in discord-notify.test.ts; what's exercised
 * here is what the drain DOES with each row — which of the four terminal
 * outcomes it settles on, when it retries instead, when it declines to call
 * Discord at all, and how it behaves when a second drain is working the same
 * rows. These are the paths that only misbehave in production (a deleted
 * webhook burning retries forever, an outage flushing a day of stale posts on
 * restart, a deploy rotation posting every row twice), so they get a fake db +
 * fake fetch rather than a live one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dbStub = {
  select: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  transaction: vi.fn(),
};
/** The handle drainNotifications gets inside `db().transaction(...)`. */
const txStub = {
  select: vi.fn(),
  update: vi.fn(),
};
vi.mock('./db', () => ({ db: () => dbStub }));
vi.mock('./log', () => ({
  log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
  sleep: () => Promise.resolve(),
}));

interface Settle {
  outcome?: string;
  settledAt?: Date;
  lastError?: string | null;
}

/** Captured `.set(...)` payloads issued through the transaction, in call order. */
let settles: Settle[] = [];
/** Writes issued on the pooled client instead of the transaction — must stay 0. */
let pooledUpdates = 0;
let deletes = 0;
/** One entry per claim query, recording the locking clause it was built with. */
let claims: Array<{ lock: unknown[] | null }> = [];
/** Interleaving of claim / post / settle, to pin the order they happen in. */
let events: string[] = [];

function row(over: Record<string, unknown> = {}) {
  return {
    id: 'row-1',
    kind: 'live',
    attempts: 0,
    createdAt: new Date('2026-08-21T11:59:00.000Z'),
    streamTitle: 'Apex ランク',
    platform: 'youtube',
    platformVideoId: 'vid1',
    thumbnailUrl: null,
    scheduledStartAt: null,
    isHidden: false,
    channelName: '空澄セナ',
    channelSlug: 'asumi-sena',
    channelAvatarUrl: null,
    accentColor: null,
    ...over,
  };
}

/**
 * A drizzle-shaped query builder: every method chains, awaiting it resolves.
 * `onCall` sees each builder method so a test can inspect e.g. the `.for()`
 * locking clause.
 */
function chain<T>(resolve: () => T, onCall?: (method: string, args: unknown[]) => void) {
  const c: Record<string, unknown> = {};
  for (const method of ['from', 'innerJoin', 'where', 'orderBy', 'limit', 'for']) {
    c[method] = (...args: unknown[]) => {
      onCall?.(method, args);
      return c;
    };
  }
  c.then = (onFulfilled?: (v: T) => unknown, onRejected?: (e: unknown) => unknown) =>
    Promise.resolve().then(resolve).then(onFulfilled, onRejected);
  return c;
}

function wireDb(
  rows: ReturnType<typeof row>[],
  opts: {
    /** Rows whose claim comes back empty — locked or settled by another drain. */
    heldElsewhere?: string[];
    /** Attempts as read UNDER THE LOCK, when it should differ from the candidate read. */
    claimedAttempts?: Record<string, number>;
  } = {},
) {
  const held = new Set(opts.heldElsewhere ?? []);

  // Candidate read on the pooled client — unlocked.
  dbStub.select.mockImplementation(() => chain(() => rows));

  // Per-row claim inside the transaction. The drain claims candidates in the
  // order it read them, so the nth claim belongs to rows[n].
  let claimIndex = 0;
  txStub.select.mockImplementation(() => {
    const candidate = rows[claimIndex++];
    const record: { lock: unknown[] | null } = { lock: null };
    claims.push(record);
    return chain(
      () => {
        if (!candidate || held.has(candidate.id)) return [];
        events.push(`claim:${candidate.id}`);
        return [{ attempts: opts.claimedAttempts?.[candidate.id] ?? candidate.attempts }];
      },
      (method, args) => {
        if (method === 'for') record.lock = args;
      },
    );
  });

  txStub.update.mockReturnValue({
    set: (values: Settle) => ({
      where: () => {
        settles.push(values);
        events.push(`settle:${values.outcome ?? 'retry'}`);
        return Promise.resolve();
      },
    }),
  });
  dbStub.update.mockReturnValue({
    set: () => ({
      where: () => {
        pooledUpdates += 1;
        return Promise.resolve();
      },
    }),
  });
  dbStub.delete.mockReturnValue({
    where: () => {
      deletes += 1;
      return Promise.resolve();
    },
  });
  dbStub.transaction.mockImplementation(async (fn: (tx: typeof txStub) => Promise<unknown>) =>
    fn(txStub),
  );
}

function okFetch() {
  return vi.fn(async () => {
    events.push('post');
    return new Response(null, { status: 204 });
  });
}

/**
 * Fresh module per test: PACING_MS and the prune/warn latches are module-level
 * state read at import time, and a 500ms real pacing sleep between rows would
 * otherwise dominate the suite.
 */
async function loadDrain(env: Record<string, string | undefined> = {}) {
  vi.resetModules();
  vi.stubEnv('NOTIFY_PACING_MS', '0');
  vi.stubEnv('DISCORD_WEBHOOK_URL', 'https://discord.example/hook');
  vi.stubEnv('PUBLIC_APP_URL', 'https://tsubaki.example');
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v as string);
  return import('./discord-notify');
}

const NOW = new Date('2026-08-21T12:00:00.000Z');

describe('provider cooldown across drains', () => {
  it('honors a 120-second wait without additional claims/sends until it expires', async () => {
    const { drainNotifications } = await loadDrain();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ retry_after: 120 }), { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    wireDb([row()]);
    await drainNotifications({ now: NOW });
    for (const seconds of [30, 60, 90]) {
      wireDb([row()]);
      await drainNotifications({
        now: new Date(NOW.getTime() + seconds * 1000),
      });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(claims).toHaveLength(1);
    wireDb([row()]);
    await drainNotifications({ now: new Date(NOW.getTime() + 120000) });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(settles.at(-1)!.outcome).toBe('sent');
  });
  it('settles the fifth 429 instead of bypassing the terminal attempt cap', async () => {
    const { drainNotifications } = await loadDrain();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ retry_after: 120 }), { status: 429 })),
    );
    wireDb([row({ attempts: 4 })]);
    expect((await drainNotifications({ now: NOW })).failed).toBe(1);
    expect(settles.at(-1)!.outcome).toBe('failed');
  });
});

beforeEach(() => {
  settles = [];
  pooledUpdates = 0;
  deletes = 0;
  claims = [];
  events = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('successful delivery', () => {
  it('posts to the webhook and settles the row sent', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    wireDb([row()]);

    const { drainNotifications } = await loadDrain();
    const result = await drainNotifications({ now: NOW });

    expect(result).toMatchObject({ sent: 1, skipped: 0, failed: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://discord.example/hook');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string);
    expect(body.embeds[0].url).toBe('https://tsubaki.example/watch/youtube/vid1');
    expect(body.allowed_mentions).toEqual({ parse: [] });

    expect(settles).toHaveLength(1);
    expect(settles[0]).toMatchObject({ outcome: 'sent' });
  });
});

describe('overlapping drains (deploy rotation, watchdog restart)', () => {
  it('locks the row with FOR UPDATE SKIP LOCKED before posting, and settles it after', async () => {
    vi.stubGlobal('fetch', okFetch());
    wireDb([row()]);

    const { drainNotifications } = await loadDrain();
    await drainNotifications({ now: NOW });

    expect(claims).toHaveLength(1);
    expect(claims[0]?.lock).toEqual(['update', { skipLocked: true }]);
    expect(events).toEqual(['claim:row-1', 'post', 'settle:sent']);
  });

  it('skips a row another drain holds or has already settled, and posts the rest', async () => {
    // Two containers draining at once read the same candidates; the one that
    // loses the row lock must move on, not queue for it and post a second copy.
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    wireDb([row({ id: 'a' }), row({ id: 'b' })], { heldElsewhere: ['a'] });

    const { drainNotifications } = await loadDrain();
    const result = await drainNotifications({ now: NOW });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['claim:b', 'post', 'settle:sent']);
    expect(settles).toHaveLength(1);
    // The other process reports row a's outcome; this one counts nothing for it.
    expect(result).toMatchObject({ sent: 1, skipped: 0, failed: 0, retryable: 0 });
  });

  it('settles inside the claiming transaction, never on the pooled client', async () => {
    // A settle outside the transaction would commit after the lock is gone —
    // the exact window a second drain needs to re-read the row as pending.
    vi.stubGlobal('fetch', okFetch());
    wireDb([row({ id: 'a' }), row({ id: 'b' })]);

    const { drainNotifications } = await loadDrain();
    await drainNotifications({ now: NOW });

    expect(dbStub.transaction).toHaveBeenCalledTimes(2);
    expect(settles).toHaveLength(2);
    expect(pooledUpdates).toBe(0);
  });

  it('cheap settles (stale, hidden) also happen under the lock', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    wireDb([
      row({ id: 'stale', createdAt: new Date('2026-08-21T11:00:00.000Z') }),
      row({ id: 'hidden', isHidden: true }),
    ]);

    const { drainNotifications } = await loadDrain();
    const result = await drainNotifications({ now: NOW });

    expect(result).toMatchObject({ skipped: 2 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(events).toEqual([
      'claim:stale',
      'settle:skipped_stale',
      'claim:hidden',
      'settle:skipped_hidden',
    ]);
    expect(pooledUpdates).toBe(0);
  });

  it("trusts the locked row's attempts over the candidate read when giving up", async () => {
    // Another drain bumped attempts between our candidate read and our claim.
    // The locked value is the truth; counting from the stale one would grant
    // the row extra retries.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('oops', { status: 503 })));
    wireDb([row({ attempts: 0 })], { claimedAttempts: { 'row-1': 4 } });

    const { drainNotifications } = await loadDrain();
    const result = await drainNotifications({ now: NOW });

    expect(result).toMatchObject({ failed: 1, retryable: 0 });
    expect(settles[0]).toMatchObject({ outcome: 'failed' });
  });

  it('leaves the row pending and ends the tick when the claim transaction fails', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    wireDb([row({ id: 'a' }), row({ id: 'b' })]);
    dbStub.transaction.mockRejectedValueOnce(new Error('connection reset'));

    const { drainNotifications } = await loadDrain();
    const result = await drainNotifications({ now: NOW });

    // Never throws (the daemon timer relies on it), posts nothing it could not
    // record, and does not press on to row b against a failing database.
    expect(result).toEqual({ sent: 0, skipped: 0, failed: 0, retryable: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(settles).toHaveLength(0);
    expect(dbStub.transaction).toHaveBeenCalledTimes(1);
    // Housekeeping still runs.
    expect(deletes).toBe(1);
  });
});

describe('rows that never reach Discord', () => {

  it('leaves a row pending when no webhook is configured', async () => {
    // Mid-setup: the operator hasn't pasted the URL yet. The row must survive
    // to be delivered once they do, and age out on its own if they never do.
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    wireDb([row()]);

    const { drainNotifications } = await loadDrain({
      DISCORD_WEBHOOK_URL: '',
      DISCORD_WEBHOOK_URL_LIVE: '',
      DISCORD_WEBHOOK_URL_SCHEDULED: '',
    });
    const result = await drainNotifications({ now: NOW });

    expect(result).toMatchObject({ sent: 0, retryable: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(settles).toHaveLength(0);
  });

  it('delivers the kind that has a webhook and holds the one that does not', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    wireDb([row({ id: 'a', kind: 'live' }), row({ id: 'b', kind: 'scheduled' })]);

    const { drainNotifications } = await loadDrain({
      DISCORD_WEBHOOK_URL: '',
      DISCORD_WEBHOOK_URL_LIVE: 'https://discord.example/live-only',
    });
    const result = await drainNotifications({ now: NOW });

    expect(result).toMatchObject({ sent: 1, retryable: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(settles).toHaveLength(1);
    expect(settles[0]).toMatchObject({ outcome: 'sent' });
  });
});

describe('failure handling', () => {
  it('gives up immediately on a 4xx — a deleted webhook never recovers', async () => {
    const fetchMock = vi.fn(async () => new Response('unknown webhook', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    wireDb([row()]);

    const { drainNotifications } = await loadDrain();
    const result = await drainNotifications({ now: NOW });

    expect(result).toMatchObject({ failed: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(settles[0]).toMatchObject({ outcome: 'failed' });
    expect(settles[0]?.lastError).toContain('404');
  });

  it('retries a 5xx without settling the row', async () => {
    const fetchMock = vi.fn(async () => new Response('oops', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    wireDb([row({ attempts: 0 })]);

    const { drainNotifications } = await loadDrain();
    const result = await drainNotifications({ now: NOW });

    expect(result).toMatchObject({ retryable: 1, failed: 0 });
    // attempts bumped, but no outcome — the row stays in the pending set.
    expect(settles[0]?.outcome).toBeUndefined();
  });

  it('settles failed once attempts are exhausted', async () => {
    const fetchMock = vi.fn(async () => new Response('oops', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    wireDb([row({ attempts: 4 })]);

    const { drainNotifications } = await loadDrain();
    const result = await drainNotifications({ now: NOW });

    expect(result).toMatchObject({ failed: 1 });
    expect(settles[0]).toMatchObject({ outcome: 'failed' });
  });

  it('stops the whole tick on a 429 rather than earning another one', async () => {
    // The limit is per webhook, so the next row would just be rate limited too.
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ retry_after: 2.5 }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    wireDb([row({ id: 'a' }), row({ id: 'b' })]);

    const { drainNotifications } = await loadDrain();
    const result = await drainNotifications({ now: NOW });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ sent: 0, retryable: 1 });
    expect(settles[0]?.outcome).toBeUndefined();
    expect(settles[0]?.lastError).toContain('2500ms');
    // Row b was never claimed — its lock was not taken and released for nothing.
    expect(claims).toHaveLength(1);
  });
});

describe('retention', () => {
  it('prunes settled rows on the first drain of the hour', async () => {
    vi.stubGlobal('fetch', okFetch());
    wireDb([row()]);

    const { drainNotifications } = await loadDrain();
    await drainNotifications({ now: NOW });
    expect(deletes).toBe(1);

    // Second drain a minute later must not re-issue the delete.
    await drainNotifications({ now: new Date(NOW.getTime() + 60_000) });
    expect(deletes).toBe(1);
  });

  it('still prunes on a tick that found nothing to send', async () => {
    wireDb([]);
    const { drainNotifications } = await loadDrain();
    const result = await drainNotifications({ now: NOW });
    expect(result).toMatchObject({ sent: 0, skipped: 0, failed: 0 });
    expect(deletes).toBe(1);
  });
});
