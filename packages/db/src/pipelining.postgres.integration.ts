/**
 * Real-driver check that createDb() never pipelines: at most one statement is
 * outstanding per socket even under concurrency, and transactions (including a
 * savepoint) still work at max_pipeline 0 with the patched driver.
 *
 * Runs in the PostgreSQL lane (`pnpm test:postgres`) against an isolated
 * database through a loopback counting proxy; it never touches hosted
 * infrastructure. The counter is the wire truth: client `Q` (simple query) and
 * `S` (Sync) frames open a statement, the server's `Z` (ReadyForQuery) closes
 * one. Supavisor drops responses to pipelined statements, so a plain Postgres
 * cannot show the production hang — it shows whether pipelining happens at all.
 */
import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';

import { createDb, sql } from './index';

const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw new Error('Explicit TSUKIMI_TEST_DATABASE_URL is required.');
const target = new URL(rawUrl);

interface SocketStats {
  outstanding: number;
  maxOutstanding: number;
  statements: number;
}

function framer(onFrame: (type: string) => void, clientSide: boolean): (chunk: Buffer) => void {
  let buf = Buffer.alloc(0);
  let startupPending = clientSide;
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (startupPending) {
        // StartupMessage has no type byte (postgres.js sends no SSLRequest: ssl is off).
        if (buf.length < 4) return;
        const length = buf.readInt32BE(0);
        if (buf.length < length) return;
        buf = buf.subarray(length);
        startupPending = false;
        continue;
      }
      if (buf.length < 5) return;
      const length = buf.readInt32BE(1);
      if (buf.length < length + 1) return;
      onFrame(String.fromCharCode(buf[0]!));
      buf = buf.subarray(length + 1);
    }
  };
}

const sockets = new Set<Socket>();
const stats: SocketStats[] = [];
const proxy = createServer((downstream) => {
  const upstream = connect(Number(target.port || 5432), target.hostname);
  sockets.add(upstream);
  sockets.add(downstream);
  upstream.on('error', () => {});
  downstream.on('error', () => {});
  const state: SocketStats = { outstanding: 0, maxOutstanding: 0, statements: 0 };
  stats.push(state);
  const fromClient = framer((type) => {
    if (type === 'Q' || type === 'S') {
      state.outstanding += 1;
      state.statements += 1;
      state.maxOutstanding = Math.max(state.maxOutstanding, state.outstanding);
    }
  }, true);
  const fromServer = framer((type) => {
    if (type === 'Z') state.outstanding = Math.max(0, state.outstanding - 1);
  }, false);
  downstream.on('data', (chunk: Buffer) => {
    fromClient(chunk);
    upstream.write(chunk);
  });
  upstream.on('data', (chunk: Buffer) => {
    fromServer(chunk);
    downstream.write(chunk);
  });
  downstream.on('end', () => upstream.end());
  upstream.on('end', () => downstream.end());
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const viaProxy = new URL(rawUrl);
viaProxy.hostname = '127.0.0.1';
viaProxy.port = String((proxy.address() as { port: number }).port);

afterAll(async () => {
  proxy.close();
  for (const socket of sockets) socket.destroy();
});

function resetStats(): void {
  stats.length = 0;
}

it('createDb keeps one statement in flight per socket under 40 concurrent zero-parameter reads', async () => {
  resetStats();
  const db = createDb(viaProxy.toString(), { max: 5 });
  try {
    const rows = await Promise.all(
      Array.from({ length: 40 }, (_, i) => db.execute(sql`select pg_sleep(0.02), ${sql.raw(String(i))} as n`)),
    );
    expect(rows).toHaveLength(40);
    expect(stats.length).toBeLessThanOrEqual(5);
    expect(stats.reduce((n, s) => n + s.statements, 0)).toBeGreaterThanOrEqual(40);
    for (const socket of stats) expect(socket.maxOutstanding).toBe(1);
  } finally {
    await db.$client.end({ timeout: 0 });
  }
});

it('a transaction with a savepoint completes while zero-parameter reads saturate the pool', async () => {
  resetStats();
  const db = createDb(viaProxy.toString(), { max: 2 });
  try {
    const outside = Promise.all(
      Array.from({ length: 20 }, () => db.execute(sql`select pg_sleep(0.02)`)),
    );
    outside.catch(() => {}); // a transaction failure should report one error, not a second unhandled one
    const result = await db.transaction(async (tx) => {
      const [row] = await tx.execute(sql`select 1 as n`);
      await tx.transaction(async (inner) => {
        await inner.execute(sql`select 2 as n`);
      });
      return row;
    });
    expect(result).toEqual({ n: 1 });
    await outside;
    for (const socket of stats) expect(socket.maxOutstanding).toBe(1);
  } finally {
    await db.$client.end({ timeout: 0 });
  }
});

it('consecutive client build errors recover without pipelining behind Sync', async () => {
  resetStats();
  const db = createDb(viaProxy.toString(), { max: 1 });
  try {
    const settled = await Promise.allSettled([
      db.execute(sql`select pg_sleep(0.02), 1 as n`),
      db.$client.unsafe('select $1::int', [undefined as unknown as number]),
      db.$client.unsafe('select $1::int', [undefined as unknown as number]),
      db.execute(sql`select 4 as n`),
      db.execute(sql`select 5 as n`),
    ]);
    expect(settled.map((r) => r.status)).toEqual([
      'fulfilled', 'rejected', 'rejected', 'fulfilled', 'fulfilled',
    ]);
    for (const result of settled) {
      if (result.status === 'rejected') expect(result.reason.code).toBe('UNDEFINED_VALUE');
    }
    // Q and recovery Sync are both counted until their ReadyForQuery reply.
    // Counting only executed SQL would miss this error-path pipeline.
    expect(stats).toHaveLength(1);
    expect(stats[0]!.maxOutstanding).toBe(1);
    expect(settled[3]).toMatchObject({ status: 'fulfilled', value: [{ n: 4 }] });
    expect(settled[4]).toMatchObject({ status: 'fulfilled', value: [{ n: 5 }] });
  } finally {
    await db.$client.end({ timeout: 0 });
  }
});

it('a stock-configured client pipelines the same shape, so the counter is live', async () => {
  resetStats();
  const client = postgres(viaProxy.toString(), { max: 5, prepare: false, fetch_types: false });
  try {
    await Promise.all(Array.from({ length: 40 }, () => client.unsafe('select pg_sleep(0.02)')));
    expect(Math.max(...stats.map((s) => s.maxOutstanding))).toBeGreaterThan(1);
  } finally {
    await client.end({ timeout: 0 });
  }
});
