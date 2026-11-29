import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

const db = new PGlite();
const user = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
let migration: string;
// A voter is a server-minted browser id; `network` is a keyed hash of its address.
const home = 'bmV0d29yay1ob21lLWZpeHR1cmUtMDE';
const cast = async (team: number, scope = 'preview', id = user, network = home) =>
  (await db.query<{ status: string }>('select public.cast_cr_cup_prediction($1, $2::uuid, $3, $4) as status', [scope, id, team, network])).rows[0]!.status;
const voter = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
const count = async () => (await db.query<{ n: number }>('select count(*)::int as n from cr_cup_prediction_vote')).rows[0]!.n;
const age = () => db.exec("update cr_cup_prediction_vote set updated_at = clock_timestamp() - interval '31 seconds'");

beforeAll(async () => {
  migration = readFileSync(new URL('../migrations/0106_cr_cup_prediction.sql', import.meta.url), 'utf8');
  await db.exec('create role anon; create role authenticated');
  await db.exec(migration);
}, 30_000);
beforeEach(async () => {
  await db.exec("truncate cr_cup_prediction_vote, cr_cup_prediction_network; update cr_cup_prediction_poll set admitted = 0, network_daily_cap = 10, opens_at = clock_timestamp() - interval '1 day', locks_at = clock_timestamp() + interval '1 day'");
});
afterAll(() => db.close());

it('inserts one vote and makes repeat submissions idempotent', async () => {
  expect(await cast(4)).toBe('ok');
  expect(await cast(4)).toBe('unchanged');
  expect(await count()).toBe(1);
  expect((await db.query('select team, saves from cr_cup_prediction_vote')).rows).toEqual([{ team: 4, saves: 1 }]);
});
it('changes the pick in place after a durable cooldown', async () => {
  await cast(4);
  expect(await cast(5)).toBe('rate_limited');
  await age();
  expect(await cast(5)).toBe('ok');
  expect(await count()).toBe(1);
  expect((await db.query('select team, saves from cr_cup_prediction_vote')).rows).toEqual([{ team: 5, saves: 2 }]);
});
it('caps each browser at ten accepted saves across requests', async () => {
  for (let n = 1; n <= 10; n++) { await age(); expect(await cast(n)).toBe('ok'); }
  await age();
  expect(await cast(11)).toBe('limit_reached');
  for (let n = 0; n < 3; n++) expect(await cast(10)).toBe('unchanged');
  expect((await db.query("select admitted from cr_cup_prediction_poll where scope = 'preview'")).rows).toEqual([{ admitted: 1 }]);
  expect((await db.query('select admitted from cr_cup_prediction_network')).rows).toEqual([{ admitted: 1 }]);
  expect((await db.query('select team, saves from cr_cup_prediction_vote')).rows).toEqual([{ team: 10, saves: 10 }]);
});
it('rejects invalid teams and unknown scopes without admission', async () => {
  expect(await cast(0)).toBe('invalid');
  expect(await cast(21)).toBe('invalid');
  expect(await cast(1, 'forged')).toBe('invalid');
  // The network must be the server's keyed hash, never a raw address or blank.
  expect(await cast(1, 'preview', user, '203.0.113.7')).toBe('invalid');
  expect(await cast(1, 'preview', user, '')).toBe('invalid');
  expect(await count()).toBe(0);
});
it('admits at most ten new browsers from one network in a day, and none of them lose their vote', async () => {
  for (let n = 1; n <= 10; n++) expect(await cast(n, 'preview', voter(n))).toBe('ok');
  expect(await cast(11, 'preview', voter(11))).toBe('network_limit');
  expect(await count()).toBe(10);
  expect((await db.query("select admitted from cr_cup_prediction_poll where scope = 'preview'")).rows).toEqual([{ admitted: 10 }]);
  // Another network is unaffected, and an admitted browser can still change its pick.
  expect(await cast(11, 'preview', voter(11), 'bmV0d29yay1vdGhlci1maXh0dXJlLTAy')).toBe('ok');
  await age();
  expect(await cast(12, 'preview', voter(1))).toBe('ok');
  expect((await db.query("select admitted from cr_cup_prediction_network where network = $1", [home])).rows).toEqual([{ admitted: 10 }]);
});
it('counts the network cap per JST day and per scope, and lets the owner tune it', async () => {
  for (let n = 1; n <= 10; n++) await cast(1, 'preview', voter(n));
  expect(await cast(1, 'production', voter(20))).toBe('ok');
  await db.exec("update cr_cup_prediction_network set day = day - 1");
  expect(await cast(1, 'preview', voter(21))).toBe('ok');
  await db.exec("update cr_cup_prediction_poll set network_daily_cap = 1 where scope = 'preview'");
  expect(await cast(1, 'preview', voter(22))).toBe('network_limit');
  expect((await db.query<{ day: string }>("select (day = (clock_timestamp() at time zone 'Asia/Tokyo')::date) as day from cr_cup_prediction_network where scope = 'preview' order by day desc limit 1")).rows[0]!.day).toBe(true);
});
it('enforces both opening and cutoff using the database clock', async () => {
  await db.exec("update cr_cup_prediction_poll set locks_at = clock_timestamp() - interval '1 second'");
  expect(await cast(1)).toBe('closed');
  await db.exec("update cr_cup_prediction_poll set locks_at = clock_timestamp() + interval '2 days', opens_at = clock_timestamp() + interval '1 day'");
  expect(await cast(1)).toBe('closed');
  expect(await count()).toBe(0);
});
it('refuses new browsers at capacity but permits existing picks to change', async () => {
  await cast(1);
  await db.exec("update cr_cup_prediction_poll set admitted = 100 where scope = 'preview'");
  expect(await cast(2, 'preview', other)).toBe('full');
  await age();
  expect(await cast(2)).toBe('ok');
});
it('isolates preview picks and capacity from production', async () => {
  await cast(1);
  await cast(2, 'production');
  expect((await db.query('select scope, team from cr_cup_prediction_vote order by scope')).rows)
    .toEqual([{ scope: 'preview', team: 1 }, { scope: 'production', team: 2 }]);
});
it('replaying the migration preserves existing votes and admission', async () => {
  await cast(1);
  await db.exec(migration);
  expect(await count()).toBe(1);
  expect((await db.query("select admitted from cr_cup_prediction_poll where scope = 'preview'")).rows).toEqual([{ admitted: 1 }]);
});
it('keeps tables and the invoker writer inaccessible through the public Data API', async () => {
  for (const role of ['anon', 'authenticated']) {
    expect((await db.query<{ allowed: boolean }>("select has_function_privilege($1, 'public.cast_cr_cup_prediction(text,uuid,integer,text)', 'EXECUTE') as allowed", [role])).rows[0]!.allowed).toBe(false);
    for (const table of ['cr_cup_prediction_poll', 'cr_cup_prediction_vote', 'cr_cup_prediction_network']) {
      expect((await db.query<{ allowed: boolean }>("select has_table_privilege($1, $2, 'SELECT, INSERT, UPDATE, DELETE') as allowed", [role, table])).rows[0]!.allowed).toBe(false);
    }
  }
  const secured = (await db.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where relname in ('cr_cup_prediction_poll', 'cr_cup_prediction_vote', 'cr_cup_prediction_network')")).rows;
  expect(secured).toHaveLength(3);
  expect(secured.every(r => r.relrowsecurity)).toBe(true);
  // No account is involved: nothing here references a profile.
  expect((await db.query("select 1 from information_schema.columns where table_name like 'cr_cup_prediction%' and column_name in ('user_id', 'supabase_user_id')")).rows).toHaveLength(0);
  expect((await db.query<{ prosecdef: boolean }>("select prosecdef from pg_proc where proname = 'cast_cr_cup_prediction'")).rows[0]!.prosecdef).toBe(false);
});
