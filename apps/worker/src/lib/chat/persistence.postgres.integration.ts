import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NewChatEvent } from '@tsukimi/db';
import type { WorkerDb } from '../db';
import { chatFlushStatement } from './persistence';
import type { ChatSnapshot } from './flush';

const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw new Error('TSUKIMI_TEST_DATABASE_URL required');
const url = new URL(rawUrl);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  || url.pathname !== '/tsukimi_pr_test' || url.search || url.hash) throw new Error('Refusing non-disposable database');
const client = postgres(rawUrl, { max: 1, prepare: false, ssl: false, connection: { statement_timeout: 5000 } });
const dbi = drizzle(client) as WorkerDb;
const streamId = '00000000-0000-4000-8000-000000000001';
let created = false;
const state: ChatSnapshot = {
  aggregate: { totalMessagesSeen: 5, uniqueChattersSeen: 3, peakMessagesPerMinute: 5, scTotalsByCurrency: { JPY: 45_000_000_000 } },
  lastEventTs: new Date('2026-09-19T00:00:00Z'),
};
const event = (actionId: string): NewChatEvent => ({
  streamId, actionId, eventType: 'superchat', authorChannelId: 'UCviewer', authorDisplayName: 'Viewer',
  tsEmitted: state.lastEventTs!, amountMicros: 45_000_000_000, currency: 'JPY', rawJson: { v: 1, message: [{ text: 'Thanks' }] },
});
const flush = (rows: NewChatEvent[], snapshot = state) => dbi.execute(chatFlushStatement(dbi, streamId, rows, snapshot));

beforeAll(async () => {
  const [existing] = await client`SELECT to_regclass('public.stream') AS stream, to_regclass('public.channel') AS channel,
    to_regclass('public.chat_event') AS event, to_regclass('public.chat_ingest_state') AS state`;
  if (Object.values(existing!).some(Boolean)) throw new Error('Refusing to overwrite existing disposable objects');
  await client.unsafe('CREATE TABLE channel(id uuid PRIMARY KEY); CREATE TABLE stream(id uuid PRIMARY KEY)');
  created = true;
  await client.unsafe(readFileSync(new URL('../../../../../packages/db/migrations/0022_chat_events.sql', import.meta.url), 'utf8'));
  await client`INSERT INTO stream(id) VALUES(${streamId})`;
});
beforeEach(async () => {
  await client.unsafe('TRUNCATE chat_event,chat_ingest_state');
  await client`INSERT INTO chat_ingest_state(stream_id,mode) VALUES(${streamId},'live')`;
});
afterAll(async () => {
  try { if (created) await client.unsafe('DROP TABLE chat_event,chat_ingest_state,stream,channel CASCADE'); }
  finally { await client.end({ timeout: 1 }); }
});

describe('atomic chat persistence through PostgreSQL', () => {
  it('an ambiguous successful commit can be retried without duplicate events or counter deltas', async () => {
    const rows = [event('a'), event('b')];
    await flush(rows); // simulate commit success with its acknowledgment lost
    await flush(rows);
    await flush([event('b'), event('c')]);
    const [result] = await client`SELECT events_persisted,total_messages_seen,sc_totals_by_currency,last_event_ts FROM chat_ingest_state`;
    expect(result).toMatchObject({ events_persisted: 3, total_messages_seen: 5, sc_totals_by_currency: { JPY: 45_000_000_000 } });
    expect(new Date(result!.last_event_ts).toISOString()).toBe(state.lastEventTs!.toISOString());
    expect((await client`SELECT count(*)::int AS n FROM chat_event`)[0]!.n).toBe(3);
  });

  it('insert failure leaves aggregate bookkeeping unchanged and retry succeeds', async () => {
    await expect(flush([{ ...event('a'), currency: null }])).rejects.toMatchObject({ cause: { code: '23514' } });
    expect((await client`SELECT events_persisted,total_messages_seen FROM chat_ingest_state`)[0]).toMatchObject({ events_persisted: 0, total_messages_seen: 0 });
    await flush([event('a')]);
    expect((await client`SELECT events_persisted FROM chat_ingest_state`)[0]!.events_persisted).toBe(1);
  });

  it('aggregate failure rolls the event insert back, so retry does not silently lose the counter', async () => {
    await client.unsafe('ALTER TABLE chat_ingest_state ADD CONSTRAINT inject_failure CHECK(total_messages_seen < 5)');
    try {
      await expect(flush([event('a')])).rejects.toMatchObject({ cause: { code: '23514' } });
      expect((await client`SELECT count(*)::int AS n FROM chat_event`)[0]!.n).toBe(0);
    } finally { await client.unsafe('ALTER TABLE chat_ingest_state DROP CONSTRAINT inject_failure'); }
    await flush([event('a')]);
    expect((await client`SELECT events_persisted FROM chat_ingest_state`)[0]!.events_persisted).toBe(1);
  });

  it('aggregate-only updates preserve eventsPersisted and both raw representations retain reader projections', async () => {
    const message = [{ text: 'Hello' }, { emoji: { emojiId: 'custom', isCustomEmoji: true } }];
    const legacy = { ...event('legacy'), rawJson: { message, stickerUrl: 'https://example.invalid/sticker', irrelevant: 'x'.repeat(1000) } };
    const compact = { ...event('compact'), rawJson: { v: 1, message, stickerUrl: 'https://example.invalid/sticker' } };
    await flush([legacy, compact]);
    await flush([], { ...state, aggregate: { ...state.aggregate, totalMessagesSeen: 9 } });
    const projections = await client`SELECT raw_json->'message' AS message,raw_json->>'stickerUrl' AS sticker FROM chat_event ORDER BY action_id`;
    expect(projections[0]).toEqual(projections[1]);
    expect((await client`SELECT events_persisted,total_messages_seen FROM chat_ingest_state`)[0]).toMatchObject({ events_persisted: 2, total_messages_seen: 9 });
  });
});
