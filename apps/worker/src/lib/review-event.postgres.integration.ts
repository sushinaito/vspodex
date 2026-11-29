import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { linkReverseMentions, resetReverseMentionDigest } from './link-reverse-mentions';
import type { WorkerDb } from './db';

// This suite owns public objects only in the explicitly named disposable DB.
// Never read DATABASE_URL or application env files, even for a local preview.
const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw new Error('TSUKIMI_TEST_DATABASE_URL is required.');
const url = new URL(rawUrl);
if (!['postgres:', 'postgresql:'].includes(url.protocol)
  || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  || url.pathname !== '/tsukimi_pr_test' || url.search || url.hash) {
  throw new Error('Refusing non-loopback or unexpected integration database.');
}
const clients = Array.from({ length: 7 }, () => postgres(rawUrl, {
  max: 1, prepare: false, ssl: false, connect_timeout: 5,
  connection: { statement_timeout: 5000, lock_timeout: 1000, idle_in_transaction_session_timeout: 10000 },
}));
const admin = clients[0]!;
const reviewer = clients.slice(1, 6);
const classifier = clients[6]!;
const worker = drizzle(admin) as WorkerDb;
const migration = readFileSync(new URL('../../../../packages/db/migrations/0063_review_event_safety.sql', import.meta.url), 'utf8');
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const JUNO = id(1), ERIS = id(2), OTHER = id(3);
const WW = 'c2848595-cef2-4518-896c-53b4263e629f';
const VAL = '6df1ff5c-84a0-43ba-80d4-d8cb9fd6c8f5';
const ERIS_VAL = 'b0cff3e1-ab13-4ddb-a795-37f3a3d841a6';
const EVENT = 'af0b3bc3-b8af-439b-a6e1-d8ef9f328615';
let created = false;

beforeAll(async () => {
  const objects = await admin`SELECT to_regclass('public.stream') AS stream`;
  if (objects[0]!.stream) throw new Error('Disposable public.stream already exists; refusing to overwrite it.');
  await admin.unsafe(`
    DO $$ BEGIN
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='grok_second_pass') THEN CREATE ROLE grok_second_pass NOLOGIN BYPASSRLS; END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    END $$;
    CREATE TABLE channel (id uuid PRIMARY KEY, slug text, display_name text, aliases text[], is_active boolean DEFAULT true, review_status text DEFAULT 'approved');
    CREATE TABLE external_streamer (id uuid PRIMARY KEY, review_status text, platform text, platform_handle text, platform_channel_id text,
      secondary_platform text, secondary_handle text, secondary_channel_id text);
    CREATE TABLE channel_platform_link (channel_id uuid, platform text, platform_channel_id text, platform_handle text);
    CREATE TABLE stream (id uuid PRIMARY KEY, channel_id uuid REFERENCES channel(id), title text NOT NULL DEFAULT '', description text,
      status text DEFAULT 'live', is_hidden boolean DEFAULT false, scheduled_start_at timestamptz DEFAULT now(),
      actual_start_at timestamptz, actual_end_at timestamptz, created_at timestamptz DEFAULT now());
    CREATE TABLE stream_classification (stream_id uuid PRIMARY KEY REFERENCES stream(id) ON DELETE CASCADE,
      stream_type text, game_canonical text);
    CREATE TABLE stream_collaborator (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), stream_id uuid REFERENCES stream(id), raw_name text,
      matched_channel_id uuid, external_streamer_id uuid, match_score real, confidence real, review_status text DEFAULT 'approved', source text,
      UNIQUE(stream_id,raw_name));
  `);
  created = true;
  await admin.unsafe(readFileSync(new URL('../../../../packages/db/migrations/0020_stream_events.sql', import.meta.url), 'utf8'));
  await admin.unsafe(`ALTER TABLE stream_event ADD COLUMN description jsonb, ADD COLUMN banner_hidden boolean DEFAULT false;
    ALTER TABLE stream_event ENABLE ROW LEVEL SECURITY;
    ALTER TABLE stream_event_stream ENABLE ROW LEVEL SECURITY;
    GRANT USAGE ON SCHEMA public TO grok_second_pass;
    GRANT SELECT ON channel,stream,stream_collaborator,stream_event,stream_event_stream TO grok_second_pass;
    GRANT UPDATE (review_status,matched_channel_id,external_streamer_id) ON stream_collaborator TO grok_second_pass;
    GRANT INSERT (id,slug,title,event_tag,detection_method,starts_at,ends_at,created_at,updated_at) ON stream_event TO grok_second_pass;
    GRANT INSERT,UPDATE,DELETE ON stream_event_stream TO grok_second_pass;`);
  await admin.unsafe(migration);
  for (const client of reviewer) await client`SET ROLE grok_second_pass`;
  expect(new Set((await Promise.all(clients.map((c) => c`SELECT pg_backend_pid() AS pid`))).map((rows) => rows[0]!.pid)).size).toBe(7);
});

beforeEach(async () => {
  resetReverseMentionDigest();
  await admin.unsafe('TRUNCATE stream_event_stream,stream_event,stream_collaborator,stream,channel_platform_link,channel CASCADE');
  await admin`INSERT INTO channel (id,slug,display_name,aliases) VALUES
    (${JUNO},'juno-umezono','Juno Umezono',ARRAY['junoumezono']),
    (${ERIS},'eris-suzukami','Eris Suzukami',ARRAY['erissuzukami']),
    (${OTHER},'other-talent','Other Talent',ARRAY['other-talent'])`;
});

afterAll(async () => {
  try {
    if (created) await admin.unsafe(`
      DROP TABLE stream_event_stream,stream_event,stream_collaborator,stream_classification,stream,channel_platform_link,channel,external_streamer CASCADE;
      DROP FUNCTION public.review_create_stream_event(jsonb,jsonb), public.review_event_requires_member();`);
  } finally { await Promise.all(clients.map((c) => c.end({ timeout: 1 }))); }
});

const proposed = () => ({ id: randomUUID(), slug: `review-${randomUUID()}`, title: 'Verified fishing team', detection_method: 'collab_overlap' });
type Member = { stream_id: string; expected_event_id: string | null; expected_added_reason: string | null; expected_added_at: string | null };
async function family(existing = true): Promise<Member[]> {
  await admin`INSERT INTO stream_event(id,slug,title,detection_method) VALUES(${EVENT},'original','Original','collab_overlap')`;
  const ids = [11,12,13,14,15].map(id);
  for (const streamId of ids) {
    await admin`INSERT INTO stream(id,channel_id,title) VALUES(${streamId},${JUNO},'Fishing')`;
    if (existing) await admin`INSERT INTO stream_event_stream(stream_id,event_id,added_reason) VALUES(${streamId},${EVENT},'worker')`;
  }
  return await admin<Member[]>`SELECT s.id AS stream_id,ses.event_id AS expected_event_id,
    ses.added_reason AS expected_added_reason,to_char(ses.added_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expected_added_at
    FROM stream s LEFT JOIN stream_event_stream ses ON ses.stream_id=s.id ORDER BY s.id`;
}
async function create(client: typeof admin, event: ReturnType<typeof proposed>, members: Member[]) {
  const result = await client`SELECT public.review_create_stream_event(${client.json(event)},${client.json(members)}) AS result`;
  return result[0]!.result as { status: string; changed: number; event_id?: string };
}
async function emptyNewEvents() {
  return (await admin`SELECT count(*)::int AS n FROM stream_event e WHERE e.id<>${EVENT}
    AND NOT EXISTS(SELECT 1 FROM stream_event_stream ses WHERE ses.event_id=e.id)`)[0]!.n;
}

describe('review event writes through real restricted PostgreSQL sessions', () => {
  it.each([true,false])('five concurrent reviewers of existing=%s memberships create exactly one populated event', async (existing) => {
    const members = await family(existing);
    const results = await Promise.all(reviewer.map((c) => create(c,proposed(),members)));
    expect(results.filter((r) => r.status==='applied')).toHaveLength(1);
    expect(results.filter((r) => r.status==='applied')[0]!.changed).toBe(5);
    expect(results.every((r) => ['applied','busy','stale'].includes(r.status))).toBe(true);
    expect(await emptyNewEvents()).toBe(0);
    expect((await admin`SELECT count(*)::int AS n FROM stream_event WHERE id<>${EVENT}`)[0]!.n).toBe(1);
    // A later retry with the old observation must not invent a new event.
    expect(await create(reviewer[0]!,proposed(),members)).toMatchObject({ status:'stale',changed:0 });
  });

  it('replays the old unconditional-parent race: four losing transactions roll back at COMMIT', async () => {
    await family();
    const results = await Promise.allSettled(reviewer.map((client) => client.begin(async (tx) => {
      await tx`SELECT stream_id FROM stream_event_stream ORDER BY stream_id FOR UPDATE`;
      const event = proposed();
      await tx`INSERT INTO stream_event(id,slug,title,detection_method) VALUES(${event.id},${event.slug},${event.title},${event.detection_method})`;
      return await tx`UPDATE stream_event_stream SET event_id=${event.id},added_reason='manual:grok-review' WHERE event_id=${EVENT} RETURNING stream_id`;
    })));
    expect(results.filter((r) => r.status==='fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status==='rejected').map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(['23514','23514','23514','23514']);
    expect(await emptyNewEvents()).toBe(0);
  });

  it('checks provenance/time, rejects partial stale families and keeps all other members untouched', async () => {
    const members = await family();
    await admin`UPDATE stream_event_stream SET added_reason='manual:someone-else' WHERE stream_id=${members[4]!.stream_id}`;
    expect(await create(reviewer[0]!,proposed(),members)).toMatchObject({ status:'stale',changed:0 });
    expect((await admin`SELECT count(*)::int AS n FROM stream_event_stream WHERE event_id=${EVENT}`)[0]!.n).toBe(5);
    expect((await admin`SELECT count(*)::int AS n FROM stream_event`)[0]!.n).toBe(1);
  });

  it('returns busy on a concurrent ordinary writer and succeeds only after a fresh observation', async () => {
    const members = await family();
    let release!: () => void;
    let ready!: () => void;
    const held = new Promise<void>((resolve) => { release=resolve; });
    const acquired = new Promise<void>((resolve) => { ready=resolve; });
    const holder = admin.begin(async (tx) => {
      await tx`SELECT stream_id FROM stream_event_stream WHERE stream_id=${members[0]!.stream_id} FOR UPDATE`;
      ready(); await held;
    });
    await acquired;
    try { expect(await create(reviewer[0]!,proposed(),members)).toMatchObject({ status:'busy',changed:0 }); }
    finally { release(); await holder; }
    expect(await create(reviewer[0]!,proposed(),members)).toMatchObject({ status:'applied',changed:5 });
  });

  it('fails atomically on a parent conflict or out-of-scope member', async () => {
    const members = await family();
    expect(await create(reviewer[0]!,{ ...proposed(),slug:'original' },members)).toMatchObject({ status:'conflict',changed:0 });
    await admin`UPDATE stream SET is_hidden=true WHERE id=${members[0]!.stream_id}`;
    expect(await create(reviewer[0]!,proposed(),members)).toMatchObject({ status:'out_of_scope',changed:0 });
    expect((await admin`SELECT count(*)::int AS n FROM stream_event`)[0]!.n).toBe(1);
  });

  it('rolls back the parent and earlier moves if a worker claims an orphan after validation', async () => {
    const members = await family(false);
    // Pause immediately after parent creation, without changing the production
    // function. The other writer intentionally ignores reviewer advisory locks.
    await admin.unsafe(`CREATE FUNCTION test_pause_review_parent() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(918273); RETURN NEW; END $$;
      CREATE TRIGGER test_pause_review_parent AFTER INSERT ON stream_event
      FOR EACH ROW EXECUTE FUNCTION test_pause_review_parent();`);
    await admin`SELECT pg_advisory_lock(918273)`;
    const attempt = create(reviewer[0]!,proposed(),members);
    // Attach a rejection handler before allowing the statement to fail.
    const result = attempt.then((value) => ({ value,code:'' }), (error: { code:string }) => ({ value:null,code:error.code }));
    try {
      await expect.poll(async () => (await admin`SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND objid=918273 AND NOT granted`)[0]!.n).toBe(1);
      await reviewer[1]!`INSERT INTO stream_event_stream(stream_id,event_id,added_reason) VALUES(${members[4]!.stream_id},${EVENT},'ordinary-writer')`;
    } finally { await admin`SELECT pg_advisory_unlock(918273)`; }
    try {
      expect(await result).toEqual({ value:null,code:'40001' });
      expect((await admin`SELECT count(*)::int AS n FROM stream_event`)[0]!.n).toBe(1);
      const final = await admin`SELECT stream_id,event_id,added_reason FROM stream_event_stream`;
      expect(final).toHaveLength(1);
      expect(final[0]).toMatchObject({ stream_id:members[4]!.stream_id,event_id:EVENT,added_reason:'ordinary-writer' });
    } finally { await admin.unsafe('DROP TRIGGER test_pause_review_parent ON stream_event; DROP FUNCTION test_pause_review_parent()'); }
  });

  it('bounds input and cannot write forbidden event columns or lock the stream table', async () => {
    const members = await family(false);
    for (const invalid of [[],Array(65).fill(members[0]),[members[0],members[0]]]) {
      await expect(create(reviewer[0]!,proposed(),invalid as Member[])).rejects.toMatchObject({ code:'22023' });
    }
    await expect(create(reviewer[0]!,{ ...proposed(),description:{ en:'forbidden' } } as ReturnType<typeof proposed>,members)).rejects.toMatchObject({ code:'22023' });
    await expect(reviewer[0]!`SELECT id FROM stream FOR UPDATE`).rejects.toMatchObject({ code:'42501' });
    const grants = await admin`SELECT has_function_privilege('anon','public.review_create_stream_event(jsonb,jsonb)','EXECUTE') AS anon,
      has_function_privilege('authenticated','public.review_create_stream_event(jsonb,jsonb)','EXECUTE') AS authenticated,
      has_table_privilege('grok_second_pass','stream_event','UPDATE') AS event_update,
      has_column_privilege('grok_second_pass','stream_event','description','INSERT') AS description,
      (SELECT prosecdef FROM pg_proc WHERE oid='public.review_create_stream_event(jsonb,jsonb)'::regprocedure) AS definer`;
    expect(grants[0]).toEqual({ anon:false,authenticated:false,event_update:false,description:false,definer:false });
  });
});

async function seedJuno(options: { rejection?: boolean; secondBroadcast?: boolean } = {}) {
  // Replay the observed earlier same-day 6h candidate window; the live WW
  // stream was rescheduled afterwards, so today's timestamp is not the repro.
  await admin`INSERT INTO stream(id,channel_id,title,description,status,scheduled_start_at) VALUES
    (${WW},${JUNO},'Wuthering Waves 2.8','Solo game stream','scheduled','2026-09-11T13:00:00Z'),
    (${ERIS_VAL},${ERIS},'VALORANT scrims','Team JADE: @JunoUmezono','live','2026-09-11T08:05:06Z')`;
  await admin`INSERT INTO stream_event(id,slug,title,detection_method) VALUES(${EVENT},'valorant','VALORANT','collab_overlap')`;
  await admin`INSERT INTO stream_event_stream(stream_id,event_id,added_reason) VALUES(${ERIS_VAL},${EVENT},'collab_overlap:3_shared')`;
  if (options.secondBroadcast) {
    await admin`INSERT INTO stream(id,channel_id,title,status,scheduled_start_at) VALUES(${VAL},${JUNO},'VALORANT scrims','live','2026-09-11T07:00:00Z')`;
    await admin`INSERT INTO stream_event_stream(stream_id,event_id,added_reason) VALUES(${VAL},${EVENT},'collab_overlap:3_shared')`;
  }
  if (options.rejection) await admin`INSERT INTO stream_collaborator(stream_id,raw_name,matched_channel_id,confidence,review_status,source)
    VALUES(${WW},'Eris Suzukami',${ERIS},1,'rejected','reverse_mention')`;
}

describe('reverse-mention worker replay', () => {
  it('does not reattach Juno WW through its rejected Eris link', async () => {
    await seedJuno({ rejection:true });
    expect((await linkReverseMentions(worker)).eventsAttached).toBe(0);
    expect(await admin`SELECT * FROM stream_event_stream WHERE stream_id=${WW}`).toHaveLength(0);
    expect((await admin`SELECT review_status FROM stream_collaborator WHERE stream_id=${WW}`)[0]!.review_status).toBe('rejected');
  });

  it('does not infer a second broadcast from a mention already explained by the host in the event', async () => {
    await seedJuno({ secondBroadcast:true });
    await admin`UPDATE stream SET description='Next game with @ErisSuzukami' WHERE id=${WW}`;
    await linkReverseMentions(worker);
    expect(await admin`SELECT * FROM stream_event_stream WHERE stream_id=${WW}`).toHaveLength(0);
    expect(await admin`SELECT * FROM stream_collaborator WHERE stream_id=${WW}`).toHaveLength(0);
    expect(await admin`SELECT * FROM stream_event_stream WHERE stream_id=${VAL}`).toHaveLength(1);
  });

  it('still attaches a verified lone counterpart, then uses only one digest query on the unchanged tick', async () => {
    await seedJuno();
    expect((await linkReverseMentions(worker)).eventsAttached).toBe(1);
    expect((await admin`SELECT event_id FROM stream_event_stream WHERE stream_id=${WW}`)[0]!.event_id).toBe(EVENT);
    const execute = vi.spyOn(worker,'execute');
    expect((await linkReverseMentions(worker)).skipped).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    execute.mockRestore();
  });

  it('keeps rejected rows even when a later text change no longer mentions the host', async () => {
    await seedJuno({ rejection:true });
    await admin`UPDATE stream SET description='Solo VALORANT' WHERE id=${ERIS_VAL}`;
    await linkReverseMentions(worker);
    expect((await admin`SELECT review_status FROM stream_collaborator WHERE stream_id=${WW}`)[0]!.review_status).toBe('rejected');
  });

  it('cannot evade a rejected identity by inserting its current display name', async () => {
    await seedJuno({ rejection:true });
    await admin`UPDATE stream_collaborator SET raw_name='Eris old spelling' WHERE stream_id=${WW}`;
    await linkReverseMentions(worker);
    expect(await admin`SELECT * FROM stream_event_stream WHERE stream_id=${WW}`).toHaveLength(0);
    expect(await admin`SELECT * FROM stream_collaborator WHERE stream_id=${WW}`).toHaveLength(1);
  });

  it('respects the approved survivor when a duplicate reverse-mention chip was rejected', async () => {
    await seedJuno({ rejection:true });
    await admin`UPDATE stream SET title='VALORANT team POV' WHERE id=${WW}`;
    await admin`INSERT INTO stream_collaborator(stream_id,raw_name,matched_channel_id,confidence,review_status,source)
      VALUES(${WW},'Eris',${ERIS},1,'approved','llm')`;
    const result = await linkReverseMentions(worker);
    expect(result.linked).toBe(1); // The missing forward link is now persisted too.
    expect(result.eventsAttached).toBe(1);
    expect(await admin`SELECT * FROM stream_collaborator WHERE stream_id=${WW}`).toHaveLength(2);
  });

  it('still retracts an approved worker-owned reverse link when its source mention disappears', async () => {
    await seedJuno({ rejection:true });
    await admin`UPDATE stream_collaborator SET review_status='approved' WHERE stream_id=${WW}`;
    await admin`UPDATE stream SET description='Solo VALORANT' WHERE id=${ERIS_VAL}`;
    expect((await linkReverseMentions(worker)).unlinked).toBe(1);
    expect(await admin`SELECT * FROM stream_collaborator WHERE stream_id=${WW}`).toHaveLength(0);
  });
});


it.each(['mention-first', 'classifier-first'] as const)('preserves row-scoped reviewer decisions after %s commits', async (order) => {
  await seedJuno();
  // Reproduce the classifier's raw-name conflict policy on a separate physical
  // connection, without invoking a model or claiming identity-wide rejection.
  const classify = () => classifier`INSERT INTO stream_collaborator
    (stream_id,raw_name,matched_channel_id,confidence,review_status,source)
    VALUES(${WW},'Eris',${ERIS},1,'approved','llm')
    ON CONFLICT(stream_id,raw_name) DO NOTHING`;
  if (order === 'mention-first') { await linkReverseMentions(worker); await classify(); }
  else { await classify(); await linkReverseMentions(worker); }
  const before = await admin`SELECT id,raw_name FROM stream_collaborator WHERE stream_id=${WW}`;
  expect(before).toHaveLength(order === 'mention-first' ? 2 : 1);
  const rejected = before.find(row => row.raw_name === (order === 'mention-first' ? 'Eris Suzukami' : 'Eris'))!;
  // The installed review role's conditional row operation, from another session.
  await reviewer[0]!`UPDATE stream_collaborator SET review_status='rejected'
    WHERE id=${rejected.id} AND review_status='approved'`;
  resetReverseMentionDigest();
  await linkReverseMentions(worker);
  const after = await admin`SELECT id,review_status FROM stream_collaborator WHERE stream_id=${WW}`;
  expect(after).toHaveLength(before.length);
  expect(after.find(row => row.id === rejected.id)?.review_status).toBe('rejected');
  expect(after.filter(row => row.review_status === 'approved')).toHaveLength(order === 'mention-first' ? 1 : 0);
});


describe('reciprocal mentions from multiple broadcasts of one channel', () => {
  it('preserves the first reciprocal link when an earlier-sorted second broadcast appears', async () => {
    const a1 = id(101), b1 = id(103), b2 = id(102);
    await admin`INSERT INTO stream(id,channel_id,title,description,actual_start_at) VALUES
      (${a1},${JUNO},'Solo adventure','Short description',now()),
      (${b1},${ERIS},'Playing with @JunoUmezono','Short description',now())`;
    expect(await linkReverseMentions(worker)).toMatchObject({ linked:2, unlinked:0 });
    const original = await admin`SELECT id FROM stream_collaborator
      WHERE stream_id=${b1} AND matched_channel_id=${JUNO}`;
    expect(original).toHaveLength(1);

    // Same anchor, smaller UUID: B2 is evaluated before the unchanged B1.
    await admin`INSERT INTO stream(id,channel_id,title,description,actual_start_at,scheduled_start_at)
      SELECT ${b2},${ERIS},'Also playing with @JunoUmezono','Short description',actual_start_at,scheduled_start_at
      FROM stream WHERE id=${b1}`;
    expect(await linkReverseMentions(worker)).toMatchObject({ linked:1, unlinked:0 });
    expect(await admin`SELECT stream_id,matched_channel_id FROM stream_collaborator
      ORDER BY stream_id,matched_channel_id`).toEqual([
      { stream_id:a1, matched_channel_id:ERIS },
      { stream_id:b2, matched_channel_id:JUNO },
      { stream_id:b1, matched_channel_id:JUNO },
    ]);
    expect(await admin`SELECT id FROM stream_collaborator
      WHERE stream_id=${b1} AND matched_channel_id=${JUNO}`).toEqual(original);
    expect(await admin`SELECT * FROM stream_event_stream`).toHaveLength(0);
  });
});
