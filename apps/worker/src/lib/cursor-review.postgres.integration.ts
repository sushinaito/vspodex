import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

// This suite creates fixtures, never loads application env, and refuses any
// database other than the explicitly named disposable loopback database.
const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw new Error('TSUKIMI_TEST_DATABASE_URL required');
const url = new URL(rawUrl);
if (!['postgres:', 'postgresql:'].includes(url.protocol)
  || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  || url.pathname !== '/tsukimi_pr_test' || url.search || url.hash) throw new Error('Refusing unsafe test database');
const clients = Array.from({ length: 8 }, () => postgres(rawUrl, {
  max: 1, prepare: false, ssl: false, connect_timeout: 5, onnotice: () => {},
  connection: { statement_timeout: 5000, lock_timeout: 1000, idle_in_transaction_session_timeout: 10000 },
}));
const admin = clients[0]!;
const migration = readFileSync(new URL('../../../../packages/db/migrations/0074_cursor_live_batches.sql', import.meta.url), 'utf8');
const readMigration = (name: string) => readFileSync(new URL(`../../../../packages/db/migrations/${name}`, import.meta.url), 'utf8');
const endpointMigration = readMigration('0078_cursor_batch_webhook_url.sql');
const modeScript = readFileSync(new URL('../../../../docs/automations/grok-second-pass/batch-mode.sql', import.meta.url),'utf8');
let created = false;
beforeAll(async () => {
  const existing = await admin`SELECT to_regclass('public.stream') AS stream,to_regnamespace('cursor_review') AS queue`;
  if (existing[0]!.stream || existing[0]!.queue) throw new Error('Refusing to overwrite existing fixtures');
  // Normal deployments do not have the opt-in schema yet. This forward
  // migration must remain a no-op there, including when run more than once.
  await admin.unsafe(endpointMigration);
  await admin.unsafe(endpointMigration);
  expect((await admin`SELECT to_regnamespace('cursor_review') AS queue`)[0]!.queue).toBeNull();
  await admin.unsafe(`
    DO $$ BEGIN
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='grok_second_pass') THEN CREATE ROLE grok_second_pass NOLOGIN BYPASSRLS; END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
    END $$;
    CREATE TABLE channel(id uuid PRIMARY KEY,is_active boolean DEFAULT true,review_status text DEFAULT 'approved');
    CREATE TABLE channel_platform_link(channel_id uuid);
    CREATE TABLE stream(id uuid PRIMARY KEY,channel_id uuid, status text DEFAULT 'scheduled',is_hidden boolean DEFAULT false,
      title text DEFAULT '',scheduled_start_at timestamptz DEFAULT now(),actual_start_at timestamptz,actual_end_at timestamptz);
    CREATE TABLE stream_classification(stream_id uuid PRIMARY KEY,stream_type text,game_canonical text,resolved_topic_slug text,raw_json jsonb);
    CREATE TABLE stream_collaborator(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),stream_id uuid,raw_name text,
      matched_channel_id uuid,external_streamer_id uuid,confidence real,review_status text,source text);
    CREATE TABLE external_streamer(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),display_name text);
    CREATE TABLE external_stream(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),detected_via_stream_id uuid,title text);
    CREATE SCHEMA net;
    CREATE TABLE net.test_requests(id bigserial PRIMARY KEY,body jsonb);
    CREATE FUNCTION net.http_post(url text,body jsonb DEFAULT '{}',params jsonb DEFAULT '{}',headers jsonb DEFAULT '{}',timeout_milliseconds int DEFAULT 2000)
      RETURNS bigint LANGUAGE sql AS $$ INSERT INTO net.test_requests(body) VALUES(body) RETURNING id $$;
  `);
  created = true;
  await admin.unsafe(readMigration('0020_stream_events.sql'));
  await admin.unsafe(readMigration('0063_review_event_safety.sql'));
  await admin.unsafe(migration);
  await admin.unsafe(endpointMigration);
  expect((await admin`SELECT mode FROM cursor_review.config`)[0]!.mode).toBe('disabled');
  expect((await admin`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid='public.stream'::regclass AND tgname LIKE 'cursor_review_live_%' AND tgenabled='D'`)[0]!.n).toBe(2);
  expect(new Set((await Promise.all(clients.map(c => c`SELECT pg_backend_pid() AS pid`))).map(r => r[0]!.pid)).size).toBe(8);
});
beforeEach(async () => {
  for (const c of clients) await c`RESET ROLE`;
  await admin.unsafe(`TRUNCATE cursor_review.batches,cursor_review.groups,net.test_requests,stream_event_stream,stream_event,
    stream_collaborator,stream_classification,external_stream,external_streamer,stream,channel CASCADE;
    UPDATE cursor_review.config SET mode='active',url='https://api.cursor.com/test-only',api_key='synthetic-test-only',
      dispatched=0,daily_limit=24,budget_day=(now() AT TIME ZONE 'UTC')::date;
    ALTER TABLE stream ENABLE TRIGGER cursor_review_live_insert;
    ALTER TABLE stream ENABLE TRIGGER cursor_review_live_update;`);
});
afterAll(async () => {
  try {
    if (created) await admin.unsafe(`DROP SCHEMA cursor_review CASCADE; DROP SCHEMA net CASCADE;
      DROP TABLE stream_event_stream,stream_event,stream_collaborator,stream_classification,external_stream,external_streamer,
        stream,channel_platform_link,channel CASCADE;
      DROP FUNCTION public.review_create_stream_event(jsonb,jsonb),public.review_event_requires_member();`);
  } finally { await Promise.all(clients.map(c => c.end({ timeout: 1 }))); }
});

async function family(count=7, start=new Date(), event=randomUUID()) {
  const ids = Array.from({ length: count }, () => randomUUID()).sort();
  await admin`INSERT INTO stream_event(id,slug,title,detection_method) VALUES(${event},${event},'Synthetic team','collab_overlap') ON CONFLICT DO NOTHING`;
  const channel = randomUUID();
  await admin`INSERT INTO channel(id) VALUES(${channel})`;
  await admin`INSERT INTO stream ${admin(ids.map(id => ({ id,channel_id:channel,scheduled_start_at:start })))}`;
  await admin`INSERT INTO stream_event_stream ${admin(ids.map(stream_id => ({ stream_id,event_id:event })))}`;
  return { ids,event };
}
async function live(ids: string[]) { await admin`UPDATE stream SET status='live',actual_start_at=now() WHERE id=ANY(${ids}::uuid[])`; }
async function dispatch() { return (await admin`SELECT cursor_review.dispatch_ready() AS result`)[0]!.result as { sent: number; expired: number }; }
async function requests() { return await admin`SELECT body FROM net.test_requests ORDER BY id`; }
async function claim(c=clients[1]!, batchId?: string, owner=randomUUID()) {
  const id = batchId ?? (await requests())[0]!.body.batch_id;
  await c`SET ROLE cursor_batch_reviewer`;
  const result = (await c`SELECT cursor_review.claim_batch(${id}::uuid,${owner}::uuid) AS result`)[0]!.result;
  return { id,owner,result };
}
async function finish(run: Awaited<ReturnType<typeof claim>>, success=true) {
  return (await clients[1]!`SELECT cursor_review.finish_batch(${run.id}::uuid,${run.owner}::uuid,${success}) AS ok`)[0]!.ok;
}
async function write(run: Awaited<ReturnType<typeof claim>>, target: string, c=clients[1]!) {
  return c.begin(async tx => {
    await tx`SELECT set_config('tsukimi.cursor_batch_id',${run.id},true),set_config('tsukimi.cursor_owner_id',${run.owner},true)`;
    await tx`INSERT INTO stream_collaborator(stream_id,raw_name,confidence,review_status,source)
      VALUES(${target},'Synthetic guest',1,'approved','llm')`;
  });
}

it('seven concurrent go-live transactions and dispatchers produce one POST containing all POVs', async () => {
  const { ids } = await family();
  await Promise.all(ids.map((id,i) => clients[i+1]!`UPDATE stream SET status='live' WHERE id=${id}`));
  const results = await Promise.all(clients.map(c => c`SELECT cursor_review.dispatch_ready() AS result`));
  expect(results.reduce((n,r) => n+r[0]!.result.sent,0)).toBe(1);
  expect(await requests()).toHaveLength(1);
  expect((await requests())[0]!.body).toMatchObject({ protocol:'tsukimi-cursor-batch/v1',stream_ids:ids });
  expect(JSON.stringify((await requests())[0]!.body).length).toBeLessThan(3000);
});
it('waits for expected POVs, but sends after the bounded deadline if one is delayed', async () => {
  const { ids } = await family();
  await live(ids.slice(0,6));
  expect(await dispatch()).toEqual({ sent:0,expired:0 });
  await admin`UPDATE cursor_review.groups SET ready_at=now()-interval '1 second'`;
  expect((await dispatch()).sent).toBe(1);
  expect((await requests())[0]!.body.stream_ids).toEqual(ids);
});
it('cancelled expected POVs do not hold a batch; ordinary refreshes and repeated live transitions deduplicate', async () => {
  const { ids } = await family(2);
  await live([ids[0]!]);
  await admin`UPDATE stream SET status='ended' WHERE id=${ids[1]!}`;
  expect((await dispatch()).sent).toBe(1);
  await admin`UPDATE stream SET title='Updated' WHERE id=${ids[0]!}`;
  await admin`UPDATE stream SET status='scheduled' WHERE id=${ids[0]!}`;
  await live([ids[0]!]);
  expect((await dispatch()).sent).toBe(0);
  expect(await requests()).toHaveLength(1);
});
it('does not merge unrelated events, solo streams, or another occurrence of an old event', async () => {
  const first = await family(2);
  const second = await family(2);
  const old = await family(2,new Date(Date.now()-2*3600_000),first.event);
  const solo = randomUUID();
  await admin`INSERT INTO stream(id,status) VALUES(${solo},'live')`;
  await live([...first.ids,...second.ids,...old.ids]);
  expect((await dispatch()).sent).toBe(4);
  const scopes = (await requests()).map(r => r.body.stream_ids);
  expect(scopes).toContainEqual(first.ids);
  expect(scopes).toContainEqual(second.ids);
  expect(scopes).toContainEqual(old.ids);
  expect(scopes).toContainEqual([solo]);
});
it('only one of seven duplicate deliveries can claim the batch', async () => {
  const { ids } = await family(); await live(ids); await dispatch();
  const batchId = (await requests())[0]!.body.batch_id;
  const claims = await Promise.all(clients.slice(1).map(c => claim(c,batchId)));
  expect(claims.filter(r => r.result.status==='claimed')).toHaveLength(1);
  expect(claims.filter(r => r.result.status==='unavailable')).toHaveLength(6);
});
it('overlapping expected time windows cannot give one POV to two groups', async () => {
  const start = Date.now();
  const first = await family(1,new Date(start));
  const middle = await family(1,new Date(start+9*60_000),first.event);
  const last = await family(1,new Date(start+18*60_000),first.event);
  await live(first.ids);
  await live(last.ids);
  const scopes = (await admin`SELECT stream_ids FROM cursor_review.groups`).flatMap(row => row.stream_ids);
  expect(scopes.sort()).toEqual([...first.ids,...middle.ids,...last.ids].sort());
  expect(new Set(scopes).size).toBe(scopes.length);
});
it('late starts stay behind the active owner, survive event moves, and receive one follow-up', async () => {
  const { ids } = await family(3);
  await live([ids[0]!]);
  await admin`UPDATE cursor_review.groups SET ready_at=now()-interval '1 second'`;
  await dispatch(); const run = await claim();
  // Reviewer regrouping must not move the late signal into another queue.
  const other = (await family(1)).event;
  await admin`UPDATE stream_event_stream SET event_id=${other} WHERE stream_id=${ids[1]!}`;
  await live([ids[1]!]);
  expect((await dispatch()).sent).toBe(0);
  await write(run,ids[0]!);
  expect(await finish(run)).toBe(true);
  expect((await dispatch()).sent).toBe(1);
  const followup = await claim(clients[1],(await requests())[1]!.body.batch_id);
  expect(followup.result.stream_ids).toEqual(ids);
  expect(await finish(followup)).toBe(true);
  await live([ids[2]!]);
  expect((await dispatch()).sent).toBe(0);
  const group = (await admin`SELECT blocked,live_ids,covered_ids FROM cursor_review.groups WHERE stream_ids @> ${[ids[0]!]}::uuid[]`)[0]!;
  expect(group.blocked).toBe('followup_limit');
  expect(group.live_ids).toHaveLength(3);
  expect(group.covered_ids).toHaveLength(2);
});
it('guards writes without a lease, outside scope, after finish, or after expiry; preserves ordinary worker writes', async () => {
  const { ids } = await family(1); await live(ids); await dispatch();
  const run = await claim();
  await expect(clients[1]!`INSERT INTO external_streamer(display_name) VALUES('No lease')`).rejects.toMatchObject({ code:'55000' });
  await expect(write(run,randomUUID())).rejects.toMatchObject({ code:'42501' });
  await write(run,ids[0]!);
  expect((await admin`SELECT source FROM stream_collaborator`)[0]!.source).toBe('manual:grok-review');
  expect(await finish(run)).toBe(true);
  await expect(write(run,ids[0]!)).rejects.toMatchObject({ code:'55000' });
  // No membership grants: a real login cannot escape via SET ROLE. These
  // fixture sessions themselves originate as superuser, so inspect the ACL.
  expect((await admin`SELECT pg_has_role('cursor_batch_reviewer','grok_second_pass','MEMBER') AS allowed`)[0]!.allowed).toBe(false);
  await admin`UPDATE stream_collaborator SET review_status='rejected'`;
});
it('expires a lost delivery/run without automatic retry or stale writes', async () => {
  const { ids } = await family(1); await live(ids); await dispatch();
  const run = await claim();
  await admin`UPDATE cursor_review.batches SET lease_until=now()-interval '1 second'`;
  await expect(write(run,ids[0]!)).rejects.toMatchObject({ code:'55000' });
  expect(await finish(run)).toBe(false);
  expect(await dispatch()).toEqual({ sent:0,expired:1 });
  expect((await dispatch()).sent).toBe(0);
  expect((await admin`SELECT blocked FROM cursor_review.groups`)[0]!.blocked).toBe('lease_expired');
  expect(await requests()).toHaveLength(1);
});
it('acknowledges a requested failure without recording successful coverage or retrying it', async () => {
  const { ids } = await family(1); await live(ids); await dispatch();
  const run = await claim();
  expect(await finish(run,false)).toBe(true);
  expect((await admin`SELECT state FROM cursor_review.batches WHERE id=${run.id}`)[0]!.state).toBe('failed');
  expect((await admin`SELECT blocked,covered_ids FROM cursor_review.groups`)[0]).toMatchObject({ blocked:'review_failed',covered_ids:[] });
  expect(await finish(run,true)).toBe(false);
  expect(await dispatch()).toEqual({ sent:0,expired:0 });
  await expect(write(run,ids[0]!)).rejects.toMatchObject({ code:'55000' });
});
it('a conditional owned correction preserves a newer ordinary-worker classification', async () => {
  const { ids } = await family(1); await live(ids); await dispatch();
  await admin`INSERT INTO stream_classification(stream_id,game_canonical) VALUES(${ids[0]!},'Old evidence')`;
  const run = await claim();
  const observed = (await clients[1]!`SELECT game_canonical FROM stream_classification WHERE stream_id=${ids[0]!}`)[0]!.game_canonical;
  await clients[2]!`UPDATE stream_classification SET game_canonical='New worker evidence' WHERE stream_id=${ids[0]!}`;
  const rows = await clients[1]!.begin(async tx => {
    await tx`SELECT set_config('tsukimi.cursor_batch_id',${run.id},true),set_config('tsukimi.cursor_owner_id',${run.owner},true)`;
    await tx`SELECT cursor_review.assert_owner()`;
    return tx`UPDATE stream_classification SET game_canonical='Stale reviewer decision'
      WHERE stream_id=${ids[0]!} AND game_canonical IS NOT DISTINCT FROM ${observed} RETURNING stream_id`;
  });
  expect(rows).toHaveLength(0);
  expect((await admin`SELECT game_canonical FROM stream_classification WHERE stream_id=${ids[0]!}`)[0]!.game_canonical).toBe('New worker evidence');
  expect(await finish(run,false)).toBe(true);
});
it('a real restricted login cannot change roles, read credentials, dispatch hooks, or bypass ownership', async () => {
  // CI's Docker PostgreSQL uses SCRAM, unlike a trust-authenticated local
  // initdb. This fixed password belongs only to the guarded disposable DB.
  await admin`ALTER ROLE cursor_batch_reviewer LOGIN PASSWORD 'cursor-batch-test-only'`;
  const connection = new URL(rawUrl!); connection.username='cursor_batch_reviewer'; connection.password='cursor-batch-test-only';
  const restricted = postgres(connection.toString(), { max:1,prepare:false,ssl:false,connect_timeout:5 });
  try {
    expect((await restricted`SELECT current_user`)[0]!.current_user).toBe('cursor_batch_reviewer');
    await expect(restricted`SET ROLE grok_second_pass`).rejects.toMatchObject({ code:'42501' });
    await expect(restricted`SELECT api_key FROM cursor_review.config`).rejects.toMatchObject({ code:'42501' });
    await expect(restricted`SELECT cursor_review.dispatch_ready()`).rejects.toMatchObject({ code:'42501' });
    await expect(restricted`INSERT INTO external_streamer(display_name) VALUES('No owner')`).rejects.toMatchObject({ code:'55000' });
  } finally { await restricted.end(); await admin`ALTER ROLE cursor_batch_reviewer NOLOGIN PASSWORD NULL`; }
});
it('a write transaction fences completion until it commits, then prevents further writes', async () => {
  const { ids } = await family(1); await live(ids); await dispatch(); const run = await claim();
  let release!: () => void;
  let locked!: () => void;
  const hasLock = new Promise<void>(resolve => { locked=resolve; });
  const hold = new Promise<void>(resolve => { release=resolve; });
  const transaction = clients[1]!.begin(async tx => {
    await tx`SELECT set_config('tsukimi.cursor_batch_id',${run.id},true),set_config('tsukimi.cursor_owner_id',${run.owner},true)`;
    await tx`SELECT cursor_review.assert_owner()`;
    locked(); await hold;
    await tx`INSERT INTO stream_collaborator(stream_id,raw_name,confidence,review_status,source) VALUES(${ids[0]!},'Guest',1,'approved','llm')`;
  });
  await hasLock;
  const finisher = clients[2]!;
  await finisher`SET ROLE cursor_batch_reviewer`;
  const pid = (await finisher`SELECT pg_backend_pid() AS pid`)[0]!.pid;
  const finishing = finisher`SELECT cursor_review.finish_batch(${run.id}::uuid,${run.owner}::uuid,true) AS ok`.execute();
  try {
    await expect.poll(async () => (await admin`SELECT wait_event_type FROM pg_stat_activity WHERE pid=${pid}`)[0]?.wait_event_type).toBe('Lock');
  } finally { release(); }
  await transaction;
  expect((await finishing)[0]!.ok).toBe(true);
  await expect(write(run,ids[0]!)).rejects.toMatchObject({ code:'55000' });
});
it('keeps event creation atomic through the existing helper with the batch identity', async () => {
  const { ids,event } = await family(2); await live(ids); await dispatch(); const run = await claim();
  const members = await admin`SELECT stream_id,event_id AS expected_event_id,added_reason AS expected_added_reason,
    to_char(added_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expected_added_at FROM stream_event_stream WHERE event_id=${event}`;
  const proposed = { id:randomUUID(),slug:randomUUID(),title:'Verified synthetic team',detection_method:'collab_overlap' };
  await clients[1]!.begin(async tx => {
    await tx`SELECT set_config('tsukimi.cursor_batch_id',${run.id},true),set_config('tsukimi.cursor_owner_id',${run.owner},true)`;
    expect((await tx`SELECT public.review_create_stream_event(${tx.json(proposed)},${tx.json([...members])}) AS result`)[0]!.result).toMatchObject({ status:'applied',changed:2 });
  });
  expect((await admin`SELECT count(*)::int AS n FROM stream_event_stream WHERE event_id=${proposed.id}`)[0]!.n).toBe(2);
  await expect(clients[1]!.begin(async tx => {
    await tx`SELECT set_config('tsukimi.cursor_batch_id',${run.id},true),set_config('tsukimi.cursor_owner_id',${run.owner},true)`;
    await tx`INSERT INTO stream_event(id,slug,title,detection_method) VALUES(${randomUUID()},${randomUUID()},'Empty','collab_overlap')`;
  })).rejects.toMatchObject({ code:'23514' });
});
it('caps one tick at four sends and one UTC day at 24, including concurrent drainers/restarts', async () => {
  const ids = Array.from({ length: 27 },() => randomUUID());
  await admin`INSERT INTO stream ${admin(ids.map(id => ({ id,status:'live' })))}`;
  for (let i=0;i<8;i++) expect((await dispatch()).sent).toBeLessThanOrEqual(4);
  expect(await requests()).toHaveLength(24);
  expect((await dispatch()).sent).toBe(0);
  await admin`UPDATE cursor_review.config SET budget_day=budget_day-1`;
  expect((await dispatch()).sent).toBe(3);
});
it('preserves oversize signals without dispatching a truncated group or blocking ingestion', async () => {
  const { ids } = await family(65); await live(ids);
  expect((await dispatch()).sent).toBe(0);
  expect((await admin`SELECT count(*)::int AS n FROM stream WHERE status='live'`)[0]!.n).toBe(65);
  const groups = await admin`SELECT stream_ids,blocked FROM cursor_review.groups`;
  expect(groups.every(g => g.blocked==='group_limit')).toBe(true);
  expect(new Set(groups.flatMap(g => g.stream_ids))).toEqual(new Set(ids));
});
it('does not dispatch stale/ended groups, and prunes only expired diagnostic rows', async () => {
  const { ids } = await family(1); await live(ids);
  await admin`UPDATE stream SET status='ended' WHERE id=${ids[0]!}`;
  expect((await dispatch()).sent).toBe(0);
  await live(ids);
  await admin`UPDATE cursor_review.groups SET created_at=now()-interval '2 days'`;
  expect((await dispatch()).sent).toBe(0);
  await admin`UPDATE cursor_review.groups SET created_at=now()-interval '8 days'`;
  await dispatch();
  expect(await admin`SELECT id FROM cursor_review.groups`).toHaveLength(0);
});
it('default install is inert; shadow mode captures without dispatch; migration reapply retains config', async () => {
  await expect(admin`UPDATE cursor_review.config SET api_key=NULL`).rejects.toMatchObject({ code:'23514' });
  await expect(admin`UPDATE cursor_review.config SET url=NULL`).rejects.toMatchObject({ code:'23514' });
  await admin`UPDATE cursor_review.config SET mode='disabled'`;
  const { ids } = await family(1); await live(ids);
  expect(await admin`SELECT id FROM cursor_review.groups`).toHaveLength(0);
  await admin`UPDATE cursor_review.config SET mode='shadow'`;
  const other = await family(1); await live(other.ids);
  await admin.unsafe(migration);
  expect((await admin`SELECT mode FROM cursor_review.config`)[0]!.mode).toBe('shadow');
  expect(await admin`SELECT id FROM cursor_review.groups`).toHaveLength(1);
  expect((await dispatch()).sent).toBe(0);
  for (const role of ['anon','authenticated','service_role','grok_second_pass','cursor_batch_reviewer']) {
    expect((await admin`SELECT has_table_privilege(${role},'cursor_review.config','SELECT,INSERT,UPDATE,DELETE') AS allowed`)[0]!.allowed).toBe(false);
  }
  expect((await admin`SELECT pg_has_role('cursor_batch_reviewer','grok_second_pass','MEMBER') AS inherited`)[0]!.inherited).toBe(false);
  expect((await admin`SELECT bool_and(relrowsecurity) AS secured FROM pg_class WHERE relnamespace='cursor_review'::regnamespace AND relkind='r'`)[0]!.secured).toBe(true);
});
it('accepts the issued Cursor webhook host and preserves state when validation is reapplied', async () => {
  const endpoint = 'https://api2.cursor.sh/automations/webhook/00000000-0000-4000-8000-000000000001';
  await admin`UPDATE cursor_review.config SET url=${endpoint},dispatched=3,daily_limit=8`;
  await admin.unsafe(endpointMigration);
  expect((await admin`SELECT mode,url,dispatched,daily_limit FROM cursor_review.config`)[0])
    .toEqual({mode:'active',url:endpoint,dispatched:3,daily_limit:8});
  for (const url of [
    endpoint.replace('https:', 'http:'),
    endpoint.replace('api2.cursor.sh', 'api2.cursor.sh.evil.example'),
    endpoint.replace('api2.cursor.sh', 'api2.cursor.sh@evil.example'),
    endpoint.replace('/automations/webhook/', '/other/'),
    `${endpoint}?redirect=https://evil.example`,
    `${endpoint}#fragment`,
    `${endpoint}\n`,
    'https://api2.cursor.sh/automations/webhook/not-a-uuid',
  ]) await expect(admin`UPDATE cursor_review.config SET url=${url}`).rejects.toMatchObject({code:'23514'});
  const {ids} = await family(1); await live(ids);
  expect((await dispatch()).sent).toBe(1);
  expect(await requests()).toHaveLength(1);
});
it('activation refuses old endpoints/backlog; shadow preserves legacy hooks; rollback fences an active owner', async () => {
  const setMode = async (mode: 'active'|'shadow'|'disabled') => {
    const statement = modeScript.replace(/^\\.*$/gm,'').replace(":'mode'",`'${mode}'`);
    try { await admin.unsafe(statement); } catch (error) { await admin`ROLLBACK`; throw error; }
  };
  await admin.unsafe(`CREATE TABLE public.private_grok_webhook(id boolean,url text,api_key text);
    INSERT INTO private_grok_webhook VALUES(true,'https://api.cursor.com/legacy-test','never-used-test-only');
    CREATE FUNCTION test_legacy_hook() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO net.test_requests(body) VALUES(jsonb_build_object('legacy',NEW.id)); RETURN NULL; END $$;
    CREATE TRIGGER trg_notify_grok_second_pass_ins AFTER INSERT ON stream FOR EACH ROW WHEN (NEW.status='live') EXECUTE FUNCTION test_legacy_hook();
    CREATE TRIGGER trg_notify_grok_second_pass_upd AFTER UPDATE OF status ON stream FOR EACH ROW WHEN (NEW.status='live' AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION test_legacy_hook();`);
  try {
    await setMode('shadow');
    const first = await family(1); await live(first.ids);
    expect(await requests()).toHaveLength(1);
    expect((await dispatch()).sent).toBe(0);
    await expect(setMode('active')).rejects.toThrow(/backlog/);
    await admin`DELETE FROM cursor_review.groups`;
    await admin`UPDATE cursor_review.config SET url='https://api.cursor.com/legacy-test'`;
    await expect(setMode('active')).rejects.toThrow(/destination/);
    await admin`UPDATE cursor_review.config SET url='https://api.cursor.com/test-only'`;
    await setMode('active');
    const next = await family(1); await live(next.ids);
    expect(await requests()).toHaveLength(1); // no second legacy POST
    expect((await dispatch()).sent).toBe(1);
    const run = await claim(clients[1],(await requests())[1]!.body.batch_id);
    await setMode('disabled');
    await expect(write(run,next.ids[0]!)).rejects.toMatchObject({ code:'55000' });
    const restored = await family(1); await live(restored.ids);
    expect((await requests())[2]!.body).toEqual({ legacy:restored.ids[0] });
    expect((await dispatch()).sent).toBe(0);
  } finally {
    await admin.unsafe(`DROP TRIGGER trg_notify_grok_second_pass_ins ON stream; DROP TRIGGER trg_notify_grok_second_pass_upd ON stream;
      DROP FUNCTION test_legacy_hook(); DROP TABLE private_grok_webhook;`);
  }
});
