import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ getDb: vi.fn(), fetch: vi.fn() }));
vi.mock('../db', () => ({ db: () => h.getDb() }));
import { createClipRssFallbackBudget, resetClipRssFallbackBudget } from './rss-fallback-budget';
import { ClipQuotaDeferred } from './quota';
import { runWebsubRenew } from '../../cli/websub-renew';
import { youtubeWebsubTopic, recordVerifiedWebsubTopic } from '@tsukimi/db';

const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw new Error('TSUKIMI_TEST_DATABASE_URL is required');
const url = new URL(rawUrl);
if (!['postgres:', 'postgresql:'].includes(url.protocol)
  || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  || url.pathname !== '/tsukimi_pr_test' || url.search || url.hash)
  throw new Error('Refusing non-isolated integration database');
const ns = `clip_recovery_${randomUUID().replaceAll('-', '')}`;
const clients = [0, 1].map(() => postgres(rawUrl, { max: 1, prepare: false, ssl: false,
  connect_timeout: 5, connection: { search_path: ns, statement_timeout: 5000 } }));
const databases = clients.map(c => drizzle(c));
const admin = clients[0]!;
const parent = { beforeRequest: vi.fn(async () => {}) };
const attempt = (i: number, source: 'push' | 'sweep' = 'push', units = 1) =>
  createClipRssFallbackBudget(databases[i]!, source, parent).beforeRequest(units);
let created = false;
beforeAll(async () => {
  await admin.unsafe(`CREATE SCHEMA ${ns}`); created = true;
  await admin.unsafe(`CREATE TABLE channel_platform_link (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), platform text, platform_channel_id text, websub_expires_at timestamptz, websub_subscribe_attempted_at timestamptz);
    CREATE TABLE clip_channel (LIKE channel_platform_link INCLUDING DEFAULTS, review_status text);
    CREATE TABLE youtube_quota_usage (usage_date date, units_used integer);
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='grok_second_pass') THEN CREATE ROLE grok_second_pass BYPASSRLS; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='subtitle_runner') THEN CREATE ROLE subtitle_runner; END IF;
    END $$;
    GRANT USAGE ON SCHEMA ${ns} TO anon, authenticated, grok_second_pass, subtitle_runner;
    ALTER DEFAULT PRIVILEGES IN SCHEMA ${ns} GRANT ALL ON TABLES TO anon, authenticated, grok_second_pass, subtitle_runner;`);
  await admin.unsafe(readFileSync(new URL('../../../../../packages/db/migrations/0072_clip_ingestion_recovery.sql', import.meta.url), 'utf8').replaceAll('public.', `${ns}.`));
  // Install the real shared usage reader; the rest of this fixture isolates
  // the feature reservation rather than provider dispatch.
  await admin.unsafe(`CREATE TABLE youtube_status_control(id boolean PRIMARY KEY,strict_since date);
    INSERT INTO youtube_status_control VALUES(true,NULL);
    CREATE TABLE youtube_admission_day(usage_date date,ordinary integer,status integer);`);
  const shared=readFileSync(new URL('../../../../../packages/db/migrations/0097_youtube_status_admission.sql', import.meta.url),'utf8');
  await admin.unsafe(shared.match(/CREATE OR REPLACE FUNCTION public.youtube_accounted_units[\s\S]*?\$\$;/)![0]
    .replaceAll('public.',`${ns}.`).replaceAll('pg_catalog,public',`pg_catalog,${ns}`));
  h.getDb.mockReturnValue(databases[0]);
});
beforeEach(async () => {
  await admin`TRUNCATE clip_rss_fallback_budget, youtube_quota_usage, clip_channel, channel_platform_link, websub_subscription`;
  resetClipRssFallbackBudget(); parent.beforeRequest.mockClear(); h.fetch.mockReset();
  vi.stubEnv('YOUTUBE_DAILY_QUOTA_LIMIT', '60000');
  vi.stubEnv('PUBLIC_APP_URL', 'https://example.test'); vi.stubEnv('WEBSUB_SECRET', 'test-only');
});
afterAll(async () => {
  vi.unstubAllEnvs(); vi.unstubAllGlobals();
  try { if (created) await admin.unsafe(`DROP SCHEMA ${ns} CASCADE`); }
  finally { await Promise.all(clients.map(c => c.end({ timeout: 1 }))); }
});
it('two sessions cannot reserve the last daily unit twice', async () => {
  await admin`INSERT INTO clip_rss_fallback_budget VALUES (true, (now() AT TIME ZONE 'America/Los_Angeles')::date, 299, 0, now())`;
  const pids = await Promise.all(clients.map(c => c`SELECT pg_backend_pid() AS pid`));
  expect(new Set(pids.map(r => r[0]!.pid)).size).toBe(2);
  const results = await Promise.allSettled([attempt(0), attempt(1)]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect((await admin`SELECT units_reserved FROM clip_rss_fallback_budget`)[0]!.units_reserved).toBe(300);
});
it('sweep exhaustion leaves two hundred units for pushes, including after recreating a budget', async () => {
  await admin`INSERT INTO clip_rss_fallback_budget VALUES (true, (now() AT TIME ZONE 'America/Los_Angeles')::date, 100, 100, now())`;
  await expect(attempt(0, 'sweep')).rejects.toThrow('Optional clip request deferred');
  await expect(attempt(0, 'push')).resolves.toBeUndefined();
  resetClipRssFallbackBudget();
  await expect(attempt(1, 'sweep')).rejects.toThrow();
});
it('uses Pacific database day rollover and never rewinds a future ledger row', async () => {
  await admin`INSERT INTO clip_rss_fallback_budget VALUES (true, (now() AT TIME ZONE 'America/Los_Angeles')::date - 1, 300, 100, now())`;
  await attempt(0, 'sweep');
  expect((await admin`SELECT units_reserved, sweep_units_reserved FROM clip_rss_fallback_budget`)[0]).toMatchObject({ units_reserved: 1, sweep_units_reserved: 1 });
  await admin`UPDATE clip_rss_fallback_budget SET usage_date = usage_date + 1`;
  await expect(attempt(0)).rejects.toThrow();
});
it('fresh quota usage at the 75% boundary denies without creating a reservation', async () => {
  await admin`INSERT INTO youtube_quota_usage VALUES ((now() AT TIME ZONE 'America/Los_Angeles')::date, 44999)`;
  await expect(attempt(0)).rejects.toThrow();
  expect(await admin`SELECT * FROM clip_rss_fallback_budget`).toHaveLength(0);
  expect(parent.beforeRequest).not.toHaveBeenCalled();
});
it('failed SQL fails closed and per-channel requests cannot exceed twenty units', async () => {
  const bad = { execute: vi.fn(async () => { throw new Error('offline'); }) };
  const deniedBudget = createClipRssFallbackBudget(bad, 'push', parent);
  await expect(deniedBudget.beforeRequest(1)).rejects.toThrow();
  await expect(deniedBudget.beforeRequest(1)).rejects.toThrow();
  expect(bad.execute).toHaveBeenCalledTimes(1);
  const budget = createClipRssFallbackBudget(databases[0]!, 'push', parent);
  await budget.beforeRequest(20);
  await expect(budget.beforeRequest(1)).rejects.toThrow('run_budget');
});
it('does not refund a reservation when parent admission or the HTTP attempt fails', async () => {
  const budget = createClipRssFallbackBudget(databases[0]!, 'push', { beforeRequest: async () => { throw new Error('denied'); } });
  await expect(budget.beforeRequest(1)).rejects.toThrow('denied');
  expect((await admin`SELECT units_reserved FROM clip_rss_fallback_budget`)[0]!.units_reserved).toBe(1);
});
it('commits and reports the reservation before shared admission runs', async () => {
  const onReserved = vi.fn();
  let seenByOtherSession: number | undefined;
  const parentSeesCommit = { beforeRequest: vi.fn(async () => {
    expect(onReserved).toHaveBeenCalledTimes(1);
    seenByOtherSession = (await clients[1]!`SELECT units_reserved FROM clip_rss_fallback_budget`)[0]?.units_reserved;
    throw new ClipQuotaDeferred('quota');
  }) };
  await expect(createClipRssFallbackBudget(databases[0]!, 'sweep', parentSeesCommit, onReserved).beforeRequest(1)).rejects.toThrow('quota');
  expect(seenByOtherSession).toBe(1);
});
it('ten concurrent same-source calls spend one reservation after a shared denial', async () => {
  const denying = { beforeRequest: vi.fn(async () => { throw new ClipQuotaDeferred('quota'); }) };
  const results = await Promise.allSettled(Array.from({ length: 10 }, () =>
    createClipRssFallbackBudget(databases[0]!, 'sweep', denying).beforeRequest(1)));
  expect(results.every(r => r.status === 'rejected')).toBe(true);
  expect((await admin`SELECT units_reserved, sweep_units_reserved FROM clip_rss_fallback_budget`)[0])
    .toMatchObject({ units_reserved: 1, sweep_units_reserved: 1 });
  expect(denying.beforeRequest).toHaveBeenCalledTimes(1);
});
it('callers that expire while queued never reserve after a slow holder succeeds', async () => {
  let releaseHolder!: () => void;
  const slow = { beforeRequest: vi.fn(() => new Promise<void>(resolve => { releaseHolder = resolve; })) };
  const holder = createClipRssFallbackBudget(databases[0]!, 'sweep', slow).beforeRequest(1);
  await vi.waitFor(() => expect(slow.beforeRequest).toHaveBeenCalledTimes(1));
  const controller = new AbortController();
  const waiters = Array.from({ length: 9 }, () =>
    createClipRssFallbackBudget(databases[0]!, 'sweep', parent).beforeRequest(1, controller.signal));
  controller.abort();
  expect((await Promise.allSettled(waiters)).every(r => r.status === 'rejected')).toBe(true);
  releaseHolder();
  await holder;
  expect((await admin`SELECT units_reserved FROM clip_rss_fallback_budget`)[0]!.units_reserved).toBe(1);
  expect(parent.beforeRequest).not.toHaveBeenCalled();
});
it('a run-budget refusal stops only its own parent', async () => {
  const exhausted = { beforeRequest: vi.fn(async () => { throw new ClipQuotaDeferred('run_budget'); }) };
  await expect(createClipRssFallbackBudget(databases[0]!, 'push', exhausted).beforeRequest(1)).rejects.toThrow('run_budget');
  await expect(createClipRssFallbackBudget(databases[0]!, 'push', exhausted).beforeRequest(1)).rejects.toThrow('run_budget');
  expect((await admin`SELECT units_reserved FROM clip_rss_fallback_budget`)[0]!.units_reserved).toBe(1);
  await expect(attempt(0, 'push')).resolves.toBeUndefined();
  expect((await admin`SELECT units_reserved FROM clip_rss_fallback_budget`)[0]!.units_reserved).toBe(2);
});
it('reports a committed reservation and pauses that source after a shared denial', async () => {
  const onReserved = vi.fn();
  const denying = { beforeRequest: vi.fn(async () => { throw new ClipQuotaDeferred('quota'); }) };
  await expect(createClipRssFallbackBudget(databases[0]!, 'sweep', denying, onReserved).beforeRequest(1))
    .rejects.toThrow('quota');
  expect(onReserved).toHaveBeenCalledTimes(1);
  // Later channels in the same pass stop before reserving; pushes keep their own admission.
  await expect(attempt(0, 'sweep')).rejects.toThrow('quota');
  expect((await admin`SELECT units_reserved, sweep_units_reserved FROM clip_rss_fallback_budget`)[0])
    .toMatchObject({ units_reserved: 1, sweep_units_reserved: 1 });
  await expect(attempt(0, 'push')).resolves.toBeUndefined();
  expect((await admin`SELECT units_reserved FROM clip_rss_fallback_budget`)[0]!.units_reserved).toBe(2);
});
it('does not report a reservation when the fresh quota gate denies', async () => {
  const onReserved = vi.fn();
  await admin`INSERT INTO youtube_quota_usage VALUES ((now() AT TIME ZONE 'America/Los_Angeles')::date, 44999)`;
  await expect(createClipRssFallbackBudget(databases[0]!, 'sweep', parent, onReserved).beforeRequest(1)).rejects.toThrow();
  expect(onReserved).not.toHaveBeenCalled();
});
it('protects the budget from public and unrelated privileged roles', async () => {
  expect((await admin`SELECT relrowsecurity FROM pg_class WHERE oid = 'clip_rss_fallback_budget'::regclass`)[0]!.relrowsecurity).toBe(true);
  for (const role of ['anon', 'authenticated', 'grok_second_pass', 'subtitle_runner']) {
    for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
      for (const table of ['clip_rss_fallback_budget', 'websub_subscription'])
        expect((await admin`SELECT has_table_privilege(${role}, ${table}, ${privilege}) AS allowed`)[0]!.allowed).toBe(false);
  }
});
it('renews a wrong-topic future lease while preserving same-topic leases and one-hour backoff', async () => {
  const channel = 'UC1234567890123456789012';
  await admin`INSERT INTO clip_channel (platform, platform_channel_id, review_status, websub_expires_at) VALUES ('youtube', ${channel}, 'approved', now() + interval '4 days')`;
  await admin`INSERT INTO channel_platform_link (platform, platform_channel_id, websub_expires_at) VALUES ('youtube', 'UCkeep', now() + interval '4 days')`;
  await recordVerifiedWebsubTopic(databases[0]!, 'clips', channel, `https://www.youtube.com/feeds/videos.xml?channel_id=${channel}`);
  await recordVerifiedWebsubTopic(databases[0]!, 'youtube', 'UCkeep', youtubeWebsubTopic('UCkeep'));
  h.fetch.mockImplementation(async (_url, opts) => {
    expect((await admin`SELECT websub_subscribe_attempted_at FROM clip_channel`)[0]!.websub_subscribe_attempted_at).not.toBeNull();
    expect(opts.body.get('hub.topic')).toBe(youtubeWebsubTopic(channel));
    return new Response(null, { status: 202 });
  });
  vi.stubGlobal('fetch', h.fetch);
  await runWebsubRenew({ signal: new AbortController().signal });
  expect(h.fetch).toHaveBeenCalledTimes(1);
  await runWebsubRenew({ signal: new AbortController().signal });
  expect(h.fetch).toHaveBeenCalledTimes(1);
  expect((await admin`SELECT topic FROM websub_subscription WHERE callback_kind='clips'`)[0]!.topic).toContain('/feeds/videos.xml?');
});
it('caps a renewal pass at fifty across both rosters', async () => {
  await admin`INSERT INTO clip_channel (platform, platform_channel_id, review_status) SELECT 'youtube', 'UC' || n, 'approved' FROM generate_series(1, 70) n`;
  h.fetch.mockResolvedValue(new Response(null, { status: 202 })); vi.stubGlobal('fetch', h.fetch);
  await runWebsubRenew({ signal: new AbortController().signal });
  expect(h.fetch).toHaveBeenCalledTimes(50);
});

it('a failed verification transaction cannot record the topic without its lease', async () => {
  await expect(databases[0]!.transaction(async tx => {
    await recordVerifiedWebsubTopic(tx, 'clips', 'UCrollback', youtubeWebsubTopic('UCrollback'));
    throw new Error('lease update failed');
  })).rejects.toThrow('lease update failed');
  expect(await admin`SELECT * FROM websub_subscription`).toHaveLength(0);
});
