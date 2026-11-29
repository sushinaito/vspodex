/**
 * Restart safety of the chat aggregate, end to end: the real Masterchat parser
 * (only its HTTP `post` is stubbed), the real ingest loop and the real
 * PostgreSQL flush statement on PGlite.
 *
 * Regression (2026-10-01): after a non-terminal provider crash the rebuilt
 * replay client restarted from the archive's first page while the same
 * StreamAggregator kept its counts. 100 distinct USD 1 Super Chats finished
 * `completed` with total_messages_seen 200 and USD 200. chat_event rows were
 * deduplicated by (stream_id, action_id); the aggregate was not.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Masterchat } from 'masterchat';
import { drizzle } from 'drizzle-orm/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const state = vi.hoisted(() => ({ db: null as unknown, loseAck: null as null | ((sql: string) => boolean) }));
vi.mock('../db', () => ({ db: () => state.db }));
vi.mock('../log', () => ({
  log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
  sleep: () => Promise.resolve(),
}));

import { ingestStream } from './ingest';

const { PGlite } = createRequire(
  new URL('../../../../../packages/db/package.json', import.meta.url),
)('@electric-sql/pglite');
const pg = new PGlite();
const rawDb = drizzle(pg);
const dialect = new PgDialect();
state.db = new Proxy(rawDb, {
  get(target, property, receiver) {
    // postgres-js execute returns rows; PGlite's driver wraps them in QueryResult.
    if (property === 'execute') return async (query: SQL) => {
      const rows = (await target.execute(query)).rows;
      // A lost acknowledgement: the statement committed, the caller sees a throw.
      if (state.loseAck?.(dialect.sqlToQuery(query).sql)) {
        state.loseAck = null;
        throw new Error('lost commit acknowledgement');
      }
      return rows;
    };
    return Reflect.get(target, property, receiver);
  },
});

const streamId = '00000000-0000-4000-8000-000000001001';
const NOW = Date.parse('2026-09-28T15:30:00Z');
const photo = { thumbnails: [{ url: 'https://example.invalid/avatar.png' }] };
const paidRenderer = (n: number) => ({
  liveChatPaidMessageRenderer: {
    id: `paid-${n}`,
    timestampUsec: String((NOW + n) * 1000),
    authorExternalChannelId: `UCviewer${n}`,
    authorName: { simpleText: 'Viewer' },
    authorPhoto: photo,
    purchaseAmountText: { simpleText: '$1.00' },
    message: { runs: [{ text: `thanks ${n}` }] },
    headerBackgroundColor: 4279592384,
    headerTextColor: 4294967295,
    bodyBackgroundColor: 4280191205,
    bodyTextColor: 4294967295,
    authorNameTextColor: 3019898879,
    timestampColor: 2164260863,
  },
});
const paid = (n: number) => ({ addChatItemAction: { item: paidRenderer(n) } });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** get_live_chat_replay page: actions wrapped as replay items, optional next token. */
const replayPage = (ids: number[], next?: string) => ({
  continuationContents: {
    liveChatContinuation: {
      continuations: [next
        ? { liveChatReplayContinuationData: { continuation: next } }
        : { playerSeekContinuationData: { continuation: 'end' } }],
      actions: ids.map((n) => ({ replayChatItemAction: { actions: [paid(n)], videoOffsetTimeMsec: '0' } })),
    },
  },
});
/** get_live_chat page: unwrapped actions and a zero-wait timed continuation. */
const livePage = (ids: number[], next?: string) => ({
  continuationContents: {
    liveChatContinuation: {
      continuations: [next
        ? { timedContinuationData: { continuation: next, timeoutMs: 0 } }
        : { playerSeekContinuationData: { continuation: 'end' } }],
      actions: ids.map(paid),
    },
  },
});

/**
 * Token-addressed provider. A request without one of our tokens is a fresh
 * client's generated first-page token. `serve` may throw to model a crash.
 */
let serve: (token: string, request: number) => unknown = () => replayPage([]);
const requested: string[] = [];
const originalPost = (Masterchat.prototype as unknown as { post: unknown }).post;

beforeAll(async () => {
  (Masterchat.prototype as unknown as { post: unknown }).post = async (_url: string, body: { continuation: string }) => {
    requested.push(body.continuation);
    return serve(body.continuation, requested.length);
  };
  await pg.exec('CREATE TABLE channel(id uuid PRIMARY KEY); CREATE TABLE stream(id uuid PRIMARY KEY)');
  await pg.exec(readFileSync(new URL('../../../../../packages/db/migrations/0022_chat_events.sql', import.meta.url), 'utf8'));
  await pg.query('INSERT INTO stream(id) VALUES($1)', [streamId]);
});
afterAll(async () => {
  (Masterchat.prototype as unknown as { post: unknown }).post = originalPost;
  await pg.close();
});
beforeEach(async () => {
  await pg.exec('TRUNCATE chat_event, chat_ingest_state');
  requested.length = 0;
  state.loseAck = null;
});

const ingest = (mode: 'live' | 'replay') => ingestStream({
  streamId,
  videoId: 'video-1',
  youtubeChannelId: 'UCtalent1',
  actualStartAt: new Date(NOW - 60_000),
  mode,
  rosterCache: { lookup: () => null } as unknown as import('./roster-cache').RosterCache,
  signal: new AbortController().signal,
});

async function result() {
  const [row] = (await pg.query(`SELECT status, total_messages_seen, unique_chatters_seen,
    peak_messages_per_minute, events_persisted, sc_totals_by_currency FROM chat_ingest_state`)).rows as Record<string, unknown>[];
  const [count] = (await pg.query('SELECT count(*)::int AS n FROM chat_event')).rows as { n: number }[];
  return { ...row, events: count!.n };
}

const ours = (token: string) => ['p2', 'p3', 'l2'].includes(token) ? token : 'first';

describe('chat aggregate across a client rebuild', () => {
  it.each([100, 10])('replay: a provider crash on page 2 counts %i Super Chats once', async (count) => {
    let crashed = false;
    serve = (token) => {
      if (token === 'p2') {
        if (!crashed) {
          crashed = true;
          throw new Error('Unrecognized content type found in parseAddBannerToLiveChatCommand');
        }
        return replayPage([]);
      }
      return replayPage(range(1, count), 'p2');
    };

    await ingest('replay');

    expect(await result()).toMatchObject({
      status: 'completed',
      total_messages_seen: count,
      unique_chatters_seen: count,
      peak_messages_per_minute: count,
      events_persisted: count,
      sc_totals_by_currency: { USD: count * 1_000_000 },
      events: count,
    });
    // The rebuilt client resumes at page 2 instead of re-reading the archive.
    expect(requested.map(ours)).toEqual(['first', 'p2', 'p2']);
  });

  it('replay: a lost flush acknowledgement mid-page re-reads only that page and counts it once', async () => {
    serve = (token) => token === 'p2' ? replayPage(range(101, 120)) : replayPage(range(1, 100), 'p2');
    state.loseAck = (sql) => /insert into "chat_event"/i.test(sql);

    await ingest('replay');

    expect(await result()).toMatchObject({
      status: 'completed',
      total_messages_seen: 120,
      events_persisted: 120,
      sc_totals_by_currency: { USD: 120_000_000 },
      events: 120,
    });
    expect(requested.map(ours)).toEqual(['first', 'first', 'p2']);
  });

  it('replay: a lost acknowledgement on a later page resumes at that page and keeps its unhandled suffix', async () => {
    serve = (token) => {
      if (token === 'p2') return replayPage(range(11, 160), 'p3');
      if (token === 'p3') return replayPage(range(161, 170));
      return replayPage(range(1, 10), 'p2');
    };
    // The first size-triggered flush lands at action 100, partway through page 2.
    state.loseAck = (sql) => /insert into "chat_event"/i.test(sql);

    await ingest('replay');

    expect(await result()).toMatchObject({
      status: 'completed',
      total_messages_seen: 170,
      events_persisted: 170,
      sc_totals_by_currency: { USD: 170_000_000 },
      events: 170,
    });
    expect(requested.map(ours)).toEqual(['first', 'p2', 'p2', 'p3']);
  });

  it('live: the fresh client re-delivers its recent backlog; each action counts once', async () => {
    serve = (token, request) => {
      if (token === 'l2') throw new Error('Axios got empty error response: socket hang up (ECONNRESET)');
      // The first client sees 1–5. The rebuilt client's reload token returns
      // a backlog overlapping what was already counted, plus newer chat.
      return request === 1 ? livePage(range(1, 5), 'l2') : livePage(range(3, 8));
    };

    await ingest('live');

    expect(await result()).toMatchObject({
      status: 'completed',
      total_messages_seen: 8,
      unique_chatters_seen: 8,
      events_persisted: 8,
      sc_totals_by_currency: { USD: 8_000_000 },
      events: 8,
    });
    // Live mode starts the rebuilt client from a fresh reload token.
    expect(requested.map(ours)).toEqual(['first', 'l2', 'first']);
  });
});
