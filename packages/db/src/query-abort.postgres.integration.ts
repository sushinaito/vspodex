/**
 * Real-driver cancellation through `withQueryAbort`.
 *
 * Runs in the PostgreSQL lane (`pnpm test:postgres`) against an isolated
 * database; it never touches hosted infrastructure. The second case keeps the
 * query's own socket alive through a local TCP proxy while refusing the NEW
 * socket postgres.js opens for the CancelRequest, which is the failure that
 * used to escape as an unhandled rejection.
 */
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { connect, createServer, type Socket } from 'node:net';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { createDb, sql } from './index';
import { withQueryAbort } from './query-abort';
import { QueryDeadlineError, withQueryDeadline } from './query-deadline';

const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw new Error('Explicit TSUKIMI_TEST_DATABASE_URL is required.');
const target = new URL(rawUrl);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const unhandled: unknown[] = [];
const onUnhandled = (err: unknown) => unhandled.push(err);

beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
});

it('a request deadline cancels pg_sleep and returns its only connection to the next caller', async () => {
  const db = createDb(rawUrl, { max: 1 });
  try {
    await db.$client.unsafe('select 1');
    const started = performance.now();
    await expect(withQueryDeadline(150, async () => db.$client.unsafe('select pg_sleep(5)')))
      .rejects.toBeInstanceOf(QueryDeadlineError);
    expect(await db.$client.unsafe('select 7 as n')).toMatchObject([{ n: 7 }]);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(unhandled).toEqual([]);
  } finally { await db.$client.end({ timeout: 0 }); }
});

it('cancels nested Drizzle transaction queries and lets rollback release the only connection', async () => {
  const db = createDb(rawUrl, { max: 1 });
  try {
    await db.execute(sql`SELECT 1`);
    const started = performance.now();
    await expect(withQueryDeadline(100, () => db.transaction((tx) =>
      tx.transaction((nested) => nested.execute(sql`SELECT pg_sleep(5)`)))))
      .rejects.toBeInstanceOf(QueryDeadlineError);
    expect(await withQueryDeadline(1500, () => db.execute(sql`SELECT 7 AS n`))).toMatchObject([{ n: 7 }]);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(unhandled).toEqual([]);
  } finally { await db.$client.end({ timeout: 0 }); }
});

it('drains cancelled queued transaction queries before rollback and returns the only pool slot', async () => {
  const db = createDb(rawUrl, { max: 1 });
  try {
    await db.execute(sql`SELECT 1`);
    await expect(withQueryDeadline(100, () => db.transaction(async tx => {
      await Promise.all([tx.execute(sql`SELECT pg_sleep(5)`), tx.execute(sql`SELECT 2`)]);
    }))).rejects.toBeInstanceOf(QueryDeadlineError);
    expect(await withQueryDeadline(1500, () => db.execute(sql`SELECT 7 AS n`))).toMatchObject([{ n: 7 }]);
    expect(unhandled).toEqual([]);
  } finally { await db.$client.end({ timeout: 0 }); }
});

it('rolls back instead of committing when a transaction callback returns after its deadline', async () => {
  const db = createDb(rawUrl, { max: 1 });
  try {
    await db.execute(sql`CREATE TEMP TABLE transaction_deadline_fixture(value int)`);
    await expect(withQueryDeadline(100, () => db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO transaction_deadline_fixture VALUES(1)`);
      await pause(200);
    }))).rejects.toBeInstanceOf(QueryDeadlineError);
    expect(await withQueryDeadline(1500, () => db.execute(sql`SELECT count(*)::int AS n FROM transaction_deadline_fixture`)))
      .toMatchObject([{ n: 0 }]);
    expect(unhandled).toEqual([]);
  } finally { await db.$client.end({ timeout: 0 }); }
});

it('cancels an active query with SQLSTATE 57014 and frees the single pool slot', async () => {
  const db = createDb(rawUrl, { max: 1 });
  try {
    await db.$client.unsafe('select 1');
    const controller = new AbortController();
    const pending = withQueryAbort(controller.signal, async () => db.$client.unsafe('select pg_sleep(5)'))
      .then(() => 'resolved', (err: unknown) => err);
    await pause(150);
    const started = performance.now();
    controller.abort();
    const outcome = (await pending) as { code?: string };
    expect(outcome.code).toBe('57014');
    await db.$client.unsafe('select 1');
    expect(performance.now() - started).toBeLessThan(2_000);
    await pause(50);
    expect(unhandled).toEqual([]);
  } finally {
    await db.$client.end({ timeout: 0 });
  }
});

it('contains a refused CancelRequest socket instead of leaking an unhandled rejection', async () => {
  const sockets = new Set<Socket>();
  const proxy = createServer((downstream) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    sockets.add(upstream);
    sockets.add(downstream);
    upstream.on('error', () => {});
    downstream.on('error', () => {});
    downstream.pipe(upstream);
    upstream.pipe(downstream);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const port = (proxy.address() as { port: number }).port;
  const viaProxy = new URL(rawUrl);
  viaProxy.hostname = '127.0.0.1';
  viaProxy.port = String(port);
  const db = createDb(viaProxy.toString(), { max: 1, connectTimeout: 1 });
  try {
    await db.$client.unsafe('select 1');
    const controller = new AbortController();
    const pending = withQueryAbort(controller.signal, async () => db.$client.unsafe('select pg_sleep(3)'))
      .then(() => 'resolved', (err: unknown) => err);
    await pause(150);
    // Keep the query's socket alive but refuse the new CancelRequest socket.
    proxy.close();
    controller.abort();
    await pause(1_500);
    expect(unhandled).toEqual([]);
    await pending;
  } finally {
    await db.$client.end({ timeout: 0 });
    for (const socket of sockets) socket.destroy();
  }
});

it.each(['commonjs', 'module'])('drains transaction, savepoint and reserve queues in the actual %s export', (mode) => {
  const loader = mode === 'module' ? "import postgres from 'postgres'; import assert from 'node:assert/strict';" :
    "const postgres=require('postgres'); const assert=require('node:assert/strict');";
  const program = loader + `
    (async()=>{
      const db=postgres(process.env.TSUKIMI_TEST_DATABASE_URL,{max:1,max_pipeline:0,prepare:false,fetch_types:false});
      const failures=[];process.on('unhandledRejection',e=>failures.push(e));
      const cancelPair=async tx=>{
        const first=tx.unsafe('SELECT pg_sleep(2)'), second=tx.unsafe('SELECT 2');
        const pending=Promise.all([first,second]);
        const timer=setTimeout(()=>{
          Promise.all([first.canceller(first),second.canceller(second)]).catch(e=>failures.push(e));
        },40);
        try {await pending;} finally {clearTimeout(timer);}
      };
      try {
        await db.unsafe('SELECT 1');
        await assert.rejects(db.begin(cancelPair),e=>e.code==='57014');
        assert.equal((await db.unsafe('SELECT 7 AS n'))[0].n,7);
        await assert.rejects(db.begin(tx=>tx.savepoint(cancelPair)),e=>e.code==='57014');
        assert.equal((await db.unsafe('SELECT 7 AS n'))[0].n,7);
        const reserved=await db.reserve();
        try {
          await assert.rejects(cancelPair(reserved),e=>e.code==='57014');
          assert.equal((await reserved.unsafe('SELECT 7 AS n'))[0].n,7);
        } finally {reserved.release();}
        assert.equal((await db.unsafe('SELECT 7 AS n'))[0].n,7);
        assert.deepEqual(failures,[]);
      } finally {await db.end({timeout:0});}
    })().catch(e=>{console.error(e.message);process.exitCode=1;});`;
  execFileSync(process.execPath,[`--input-type=${mode}`,'--eval',program],{
    cwd:fileURLToPath(new URL('..',import.meta.url)),env:{...process.env,DATABASE_URL:''},
    timeout:8000,stdio:'pipe',maxBuffer:4096,
  });
});
