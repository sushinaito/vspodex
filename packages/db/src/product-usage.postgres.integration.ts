import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { expect, it } from 'vitest';

it('two database sessions cannot exceed the last admitted usage batch', async () => {
  const url = process.env.TSUKIMI_TEST_DATABASE_URL;
  if (
    !url ||
    !['127.0.0.1', 'localhost'].includes(new URL(url).hostname) ||
    new URL(url).pathname !== '/tsukimi_pr_test'
  )
    throw Error('Disposable PostgreSQL required');
  const ns = `usage_${randomUUID().replaceAll('-', '')}`;
  const pg = postgres(url, { max: 1, prepare: false, max_pipeline: 0, onnotice: () => {} });
  const peer = postgres(url, { max: 1, prepare: false, max_pipeline: 0, onnotice: () => {} });
  const migration = readFileSync(new URL('../migrations/0099_product_usage.sql', import.meta.url), 'utf8')
    .replaceAll('public.', `${ns}.`)
    .replaceAll('pg_catalog,public', `pg_catalog,${ns}`);
  const subject = randomUUID();
  const record = (db: postgres.Sql | postgres.TransactionSql, id = subject) =>
    db.unsafe(
      `select ${ns}.record_product_usage(
    'production',(clock_timestamp() at time zone 'Asia/Tokyo')::date,$1,true,1,1,1,0,true,false) as ok`,
      [id],
    );
  try {
    await pg.unsafe(`create schema ${ns}; do $$ begin
      if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
      if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
    end $$;`);
    await pg.unsafe(migration);
    await record(pg);
    await pg.unsafe(`update ${ns}.product_usage_day set batches=2999`);
    const pid = (await peer`select pg_backend_pid() as pid`)[0]!.pid;
    let pending: Promise<Awaited<ReturnType<typeof record>>> | undefined;
    await pg.begin(async (tx) => {
      expect((await record(tx))[0]!.ok).toBe(true);
      pending = Promise.resolve(record(peer, randomUUID()));
      let waiting = false;
      for (let i = 0; i < 20; i++) {
        waiting = !!(await tx`select 1 from pg_stat_activity where pid=${pid} and wait_event_type='Lock'`)
          .length;
        if (waiting) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(waiting).toBe(true);
    });
    expect((await pending!)[0]!.ok).toBe(false);
    expect((await pg.unsafe(`select batches,identities,capped from ${ns}.product_usage_day`))[0]).toEqual({
      batches: 3000,
      identities: 1,
      capped: true,
    });
  } finally {
    await peer.end();
    await pg.unsafe(`drop schema if exists ${ns} cascade`);
    await pg.end();
  }
});
