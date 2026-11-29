import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { usageQuery } from './product-usage';
const db = new PGlite();
const day = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
const a = '00000000-0000-4000-8000-000000000001';
const b = '00000000-0000-4000-8000-000000000002';
beforeAll(async () => {
  await db.exec('create role anon; create role authenticated; create role service_role;');
  await db.exec(readFileSync(new URL('../migrations/0099_product_usage.sql', import.meta.url), 'utf8'));
});
afterAll(() => db.close());
beforeEach(async () => {
  await db.exec(
    'truncate product_usage_daily,product_usage_day; update product_usage_control set started_at=null;',
  );
});
async function record({
  subject = a,
  account = true,
  success = 1,
  limited = false,
  scope = 'production',
  date = day,
} = {}) {
  const result = await db.query<{ ok: boolean }>(
    `select record_product_usage($1,$2::date,$3::uuid,$4,0,0,$5,0,false,$6) as ok`,
    [scope, date, subject, account, success, limited],
  );
  return result.rows[0]!.ok;
}
it('deduplicates deliveries, unions feature flags, and separates preview from production', async () => {
  expect(await record()).toBe(true);
  expect(await record()).toBe(true);
  await record({ success: 2 });
  await record({ scope: 'preview' });
  const rows = await db.query(
    'select scope,exposed,attempted,succeeded,engaged from product_usage_daily order by scope',
  );
  expect(rows.rows).toEqual([
    { scope: 'preview', exposed: 1, attempted: 1, succeeded: 1, engaged: true },
    { scope: 'production', exposed: 3, attempted: 3, succeeded: 3, engaged: true },
  ]);
  await db.exec(readFileSync(new URL('../migrations/0099_product_usage.sql', import.meta.url), 'utf8'));
  expect((await db.query("select batches from product_usage_day where scope='production'")).rows).toEqual([
    { batches: 3 },
  ]);
});
it('enforces admission and identity caps transactionally', async () => {
  await record();
  await db.exec("update product_usage_day set batches=2999 where scope='production'");
  expect(await record()).toBe(true);
  expect(await record({ subject: b })).toBe(false);
  expect((await db.query('select batches,capped,identities from product_usage_day')).rows).toEqual([
    { batches: 3000, capped: true, identities: 1 },
  ]);
  await record({ scope: 'preview' });
  await db.exec("update product_usage_day set identities=50 where scope='preview'");
  expect(await record({ scope: 'preview', subject: b })).toBe(false);
});
it('marks a locally limited day partial without stopping other visitors', async () => {
  expect(await record({ limited: true })).toBe(true);
  expect(await record({ subject: b })).toBe(true);
  expect((await db.query('select partial,capped from product_usage_day')).rows).toEqual([
    { partial: true, capped: false },
  ]);
});
it('rejects stale and invalid input; prunes expired identity rows on day rollover', async () => {
  await db.query("insert into product_usage_day(scope,day) values('production',$1::date-31)", [day]);
  await db.query(
    "insert into product_usage_daily(scope,day,subject,account) values('production',$1::date-31,$2,true)",
    [day, a],
  );
  expect(await record({ date: '2000-01-01' })).toBe(false);
  expect(await record({ success: 128 })).toBe(false);
  expect(await record()).toBe(true);
  expect((await db.query('select count(*)::int as n from product_usage_daily')).rows).toEqual([{ n: 1 }]);
});
it('keeps identities and functions inaccessible to Data API roles', async () => {
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await db.exec(`set role ${role}`);
    await expect(db.query('select * from product_usage_daily')).rejects.toThrow(/permission denied/);
    await expect(record()).rejects.toThrow(/permission denied/);
    await db.exec('reset role');
  }
  expect(
    (
      await db.query(
        "select count(*)::int as n from pg_class where relname like 'product_usage_%' and relrowsecurity",
      )
    ).rows,
  ).toEqual([{ n: 3 }]);
});
it('calculates account repeat across days, excluding partial days and anonymous identities', async () => {
  await db.query("update product_usage_control set started_at=$1::date-10 where scope='production'", [day]);
  await db.query(
    "insert into product_usage_day(scope,day,partial) select 'production',$1::date-n,n=3 from generate_series(1,3)n",
    [day],
  );
  await db.query(
    `insert into product_usage_daily(scope,day,subject,account,exposed,attempted,succeeded,engaged)
    values ('production',$1::date-1,$2,true,3,3,3,true),('production',$1::date-2,$2,true,1,1,1,true),
    ('production',$1::date-1,$3,true,2,2,2,true),('production',$1::date-3,$3,true,3,3,3,true),
    ('production',$1::date-2,$3,false,1,1,1,true)`,
    [day, a, b],
  );
  const query = new PgDialect().sqlToQuery(usageQuery('production', day));
  const result = (
    await db.query<{ snapshot: { periods: Record<string, unknown[]>; days: unknown[] } }>(
      query.sql,
      query.params,
    )
  ).rows[0]!.snapshot;
  expect(result.periods['7']?.slice(0, 2)).toEqual([
    { users: 1, repeat: 1, activeDays: 2 },
    { users: 2, repeat: 0, activeDays: 2 },
  ]);
  expect(JSON.stringify(result)).not.toContain(a);
  expect(result.days).toHaveLength(3);
});
it('keeps a full retention window below the storage and response budgets', async () => {
  await db.query("update product_usage_control set started_at=$1::date-40 where scope='production'", [day]);
  await db.query(
    "insert into product_usage_day(scope,day) select 'production',$1::date-n from generate_series(0,30)n",
    [day],
  );
  await db.query(
    `insert into product_usage_daily(scope,day,subject,account,exposed,attempted,succeeded,engaged)
    select 'production',$1::date-d,md5(u::text)::uuid,true,127,127,127,true
    from generate_series(0,30)d cross join generate_series(1,1000)u`,
    [day],
  );
  const bytes = Number(
    (await db.query<{ bytes: number }>("select pg_total_relation_size('product_usage_daily') as bytes"))
      .rows[0]!.bytes,
  );
  const query = new PgDialect().sqlToQuery(usageQuery('production', day));
  const result = (await db.query(query.sql, query.params)).rows[0]!;
  const responseBytes = JSON.stringify(result).length;
  expect(bytes).toBeLessThan(10_000_000);
  expect(responseBytes).toBeLessThan(32_000);
  console.info('Usage fixture: 31,000 daily identities', {
    storageBytes: bytes,
    aggregateResponseBytes: responseBytes,
  });
});
