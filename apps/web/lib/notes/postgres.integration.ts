import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '@tsukimi/db/schema';
import type { DB } from '@tsukimi/db';
import { sql as querySql } from '@tsukimi/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const routing = vi.hoisted(() => ({ getDb: vi.fn(), profile: vi.fn() }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: routing.getDb }));
vi.mock('@/lib/auth/session', () => ({ getSession: routing.profile }));
vi.mock('@/lib/security/rate-limit', () => ({ consume: () => ({ allowed: true }) }));
import { allocateNote, NOTE_RESERVED_BYTES } from '@/lib/notes/admission';
import { createNoteAction, deleteNoteAction } from '@/lib/actions/notes';
import { getOrCreateProfile } from '@/lib/auth/create-profile';
import { createPostgresProfileStore } from '@/lib/auth/profile-store';
import { recordPlay } from '@/lib/listening-history/queries';

const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw new Error('Explicit TSUKIMI_TEST_DATABASE_URL is required.');
const url = new URL(rawUrl);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  || url.pathname !== '/tsukimi_pr_test' || url.search || url.hash) throw new Error('Refusing non-isolated test database.');
const ns = `security_${randomUUID().replaceAll('-', '')}`;
const clients = [0, 1].map(() => postgres(rawUrl, { max: 1, prepare: false, ssl: false, connect_timeout: 5,
  connection: { search_path: ns, statement_timeout: 5000, lock_timeout: 1000 } }));
const databases = clients.map((client) => drizzle(client, { schema }));
const context = new AsyncLocalStorage<DB>();
const within = <T>(index: number, work: () => Promise<T>) => context.run(databases[index]!, work);
const A = '00000000-0000-4000-8000-000000000011';
const B = '00000000-0000-4000-8000-000000000012';
const LEGACY = '00000000-0000-4000-8000-000000000013';
const ORPHAN = '00000000-0000-4000-8000-000000000014';
const S = '10000000-0000-4000-8000-000000000001';
const T = '10000000-0000-4000-8000-000000000002';
const migration = (name: string) => readFileSync(new URL(`../../../../packages/db/migrations/${name}`, import.meta.url), 'utf8')
  .replaceAll('public.', `${ns}.`).replaceAll('auth.users', `${ns}.auth_users`);
const note = (userId = A, streamId = S) => ({ userId, streamId, body: 'note', positionSeconds: 2 });
const sql = clients[0]!;
let created = false;

beforeAll(async () => {
  routing.getDb.mockImplementation(() => { const db = context.getStore(); if (!db) throw new Error('Missing connection context'); return db; });
  await sql.unsafe(`CREATE SCHEMA ${ns}`); created = true;
  await sql.unsafe(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
      -- Roles are cluster-wide: the worker suite reuses this role after us.
      -- Match scripts/db/roles/grok_second_pass_role.sql so grant-denial tests
      -- also cover the actual BYPASSRLS role rather than a weaker substitute.
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='grok_second_pass') THEN CREATE ROLE grok_second_pass NOLOGIN BYPASSRLS; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='subtitle_runner') THEN CREATE ROLE subtitle_runner; END IF;
    END $$;
    CREATE TABLE auth_users (id uuid PRIMARY KEY);
    CREATE TABLE user_profile (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), supabase_user_id uuid NOT NULL UNIQUE,
      username text NOT NULL UNIQUE, display_name text NOT NULL, avatar_url text, status_message text, bio text,
      oshi_channel_id uuid, accent_color text, theme_preference text NOT NULL DEFAULT 'dark',
      ui_language text NOT NULL DEFAULT 'zh-Hant', ai_subtitle_notice_ack_at timestamptz,
      subtitle_appearance jsonb, onboarded_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE stream (id uuid PRIMARY KEY, status text NOT NULL);
    CREATE TABLE user_playlist (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES user_profile(id) ON DELETE CASCADE, share_token text);
    CREATE TABLE user_playlist_item (playlist_id uuid REFERENCES user_playlist(id) ON DELETE CASCADE);
    INSERT INTO user_profile (id,supabase_user_id,username,display_name) VALUES ('${LEGACY}','${LEGACY}','legacy','Legacy');
  `);
  expect((await sql`SELECT rolbypassrls FROM pg_roles WHERE rolname='grok_second_pass'`)[0]!.rolbypassrls).toBe(true);
  await sql.unsafe(migration('0028_stream_note.sql'));
  await sql.unsafe(migration('0022_listening_event.sql'));
  await sql.unsafe(`INSERT INTO listening_event(user_id,track_key) VALUES ('${ORPHAN}','legacy+0')`);
  await sql.unsafe(migration('0065_account_deletion_integrity.sql'));
  await sql.unsafe(migration('0067_note_storage_budget.sql'));
  for (const name of ['user_role_assignment','user_favorite','user_music_preference','stream_watch_progress',
    'subtitle_cue_feedback','user_feedback','user_clip_favorite','user_clip_block','user_clip_channel_block']) {
    await sql.unsafe(`CREATE TABLE ${name} (user_id uuid REFERENCES user_profile(id) ON DELETE CASCADE)`);
  }
  await sql.unsafe(migration('0065_account_deletion_integrity.sql'));
  await sql.unsafe(migration('0067_note_storage_budget.sql'));
  const pids = await Promise.all(clients.map((client) => client`SELECT pg_backend_pid() AS pid`));
  expect(pids[0]![0]!.pid).not.toBe(pids[1]![0]!.pid);
}, 30000);

beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.stubEnv('NOTE_MAX_PER_ACCOUNT', '3'); vi.stubEnv('NOTE_MAX_SITE', '5');
  vi.stubEnv('NOTE_DATABASE_CEILING_BYTES', '1000000000');
  routing.profile.mockResolvedValue({ profile: { id: A } });
  await sql.unsafe(`DELETE FROM auth_users; DELETE FROM user_profile WHERE id <> '${LEGACY}';
    DELETE FROM listening_event WHERE user_id <> '${ORPHAN}'; DELETE FROM stream_note;
    DELETE FROM stream;
    INSERT INTO auth_users VALUES ('${A}'),('${B}');
    INSERT INTO user_profile(id,supabase_user_id,username,display_name) VALUES ('${A}','${A}','account_a','A'),('${B}','${B}','account_b','B');
    INSERT INTO stream VALUES ('${S}','live'),('${T}','ended');
    UPDATE note_storage_budget SET measured_at=now(), measured_database_bytes=100000000, reserved_bytes=0;
  `);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  try { if (created) await sql.unsafe(`DROP SCHEMA ${ns} CASCADE`); }
  finally { await Promise.all(clients.map((client) => client.end({ timeout: 1 }))); }
});
const countNotes = async () => Number((await sql`SELECT count(*)::int AS n FROM stream_note`)[0]!.n);
const outcomes = async (tasks: Promise<unknown>[]) => Promise.allSettled(tasks);
const success = (r: PromiseSettledResult<unknown>) => r.status === 'fulfilled' && !!(r.value as { note?: unknown }).note;
async function seedNotes(user: string, n: number, stream = S) {
  await sql`INSERT INTO stream_note(user_id,stream_id,body) SELECT ${user}::uuid,${stream}::uuid,'seed' FROM generate_series(1,${n})`;
}

// Barriers hold real transactions open, so tests establish visibility and FK
// behavior across two physical connections rather than relying on timing.
async function held(work: (tx: DB) => Promise<unknown>) {
  let release!: () => void; let ready!: () => void; let failed!: (e: unknown) => void;
  const proceed = new Promise<void>((r) => { release = r; });
  const started = new Promise<void>((r, reject) => { ready = r; failed = reject; });
  const task = databases[0]!.transaction(async (tx) => { const value = await work(tx as unknown as DB); ready(); await proceed; return value; });
  void task.catch(failed); await started;
  return { task, release };
}

function simultaneousSignupDatabases(): DB[] {
  let release!: () => void; let arrivals = 0;
  const bothAtInsert = new Promise<void>((resolve) => { release = resolve; });
  // Hold each real INSERT until both callbacks have completed their initial
  // real SELECT. No SQL result is mocked and writes use separate connections.
  return databases.map((db) => new Proxy(db, {
    get(target, key, receiver) {
      if (key !== 'insert') return Reflect.get(target, key, receiver);
      return (table: typeof schema.userProfile) => ({
        values: (values: typeof schema.userProfile.$inferInsert) => ({
          onConflictDoNothing: () => ({
            returning: async (fields: { id: typeof schema.userProfile.id; onboardedAt: typeof schema.userProfile.onboardedAt }) => {
              if (++arrivals >= 2) release();
              await bothAtInsert;
              return target.insert(table).values(values).onConflictDoNothing().returning(fields);
            },
          }),
        }),
      });
    },
  }));
}

describe('note admission on two PostgreSQL connections', () => {
  it('caps one account across different streams under simultaneous allocation', async () => {
    await seedNotes(A, 2);
    const results = await outcomes([within(0, () => allocateNote(note(A, S))), within(1, () => allocateNote(note(A, T)))]);
    expect(results.filter(success)).toHaveLength(1); expect(await countNotes()).toBe(3);
  });
  it('caps all accounts site-wide under simultaneous allocation', async () => {
    await seedNotes(A, 2); await seedNotes(B, 2);
    const results = await outcomes([within(0, () => allocateNote(note(A))), within(1, () => allocateNote(note(B)))]);
    expect(results.filter(success)).toHaveLength(1); expect(await countNotes()).toBe(5);
  });
  it('refuses a held shared lock and sees the committed last slot afterwards', async () => {
    await seedNotes(A, 2);
    const writer = await held((tx) => context.run(tx, () => allocateNote(note())));
    try { await expect(within(1, () => allocateNote(note(A, T)))).resolves.toMatchObject({ reason: 'busy' }); }
    finally { writer.release(); }
    await writer.task;
    expect(await within(1, () => allocateNote(note(A, T)))).toHaveProperty('error');
    expect(await countNotes()).toBe(3);
  });
  it('grandfathers old over-cap content and never refunds physical space on deletion', async () => {
    await seedNotes(A, 7);
    expect(await within(0, () => allocateNote(note(B)))).toHaveProperty('error');
    expect(await countNotes()).toBe(7);
    await sql`UPDATE note_storage_budget SET reserved_bytes=${NOTE_RESERVED_BYTES}`;
    const id = String((await sql`SELECT id FROM stream_note LIMIT 1`)[0]!.id);
    routing.profile.mockResolvedValueOnce({ profile: { id: B } });
    await within(0, () => deleteNoteAction(id)); expect(await countNotes()).toBe(7);
    await within(0, () => deleteNoteAction(id)); expect(await countNotes()).toBe(6);
    expect(Number((await sql`SELECT reserved_bytes FROM note_storage_budget`)[0]!.reserved_bytes)).toBe(NOTE_RESERVED_BYTES);
  });
  it('uses a shared physical reservation and fails closed when the remaining bytes are spent', async () => {
    await sql`UPDATE note_storage_budget SET measured_database_bytes=997980000`;
    expect(await within(0, () => allocateNote(note(A)))).toHaveProperty('note');
    expect(await within(1, () => allocateNote(note(B)))).toHaveProperty('error');
    expect(await countNotes()).toBe(1);
    expect(Number((await sql`SELECT reserved_bytes FROM note_storage_budget`)[0]!.reserved_bytes)).toBe(NOTE_RESERVED_BYTES);
  });
  it('refreshes expired physical data once and persists a refusal sample', async () => {
    await sql`UPDATE note_storage_budget SET measured_at=now()-interval '61 seconds', measured_database_bytes=1, reserved_bytes=500000`;
    vi.stubEnv('NOTE_DATABASE_CEILING_BYTES', '1');
    expect(await within(0, () => allocateNote(note()))).toHaveProperty('error');
    const first = (await sql`SELECT measured_at,measured_database_bytes,reserved_bytes FROM note_storage_budget`)[0]!;
    expect(Number(first.measured_database_bytes)).toBeGreaterThan(1); expect(Number(first.reserved_bytes)).toBe(0);
    expect(await within(1, () => allocateNote(note(B)))).toHaveProperty('error');
    const second = (await sql`SELECT measured_at FROM note_storage_budget`)[0]!;
    expect(second.measured_at).toEqual(first.measured_at); expect(await countNotes()).toBe(0);
  });
  it('rolls reservations back when an FK rejects a stale authenticated profile', async () => {
    await sql`DELETE FROM auth_users WHERE id=${A}::uuid`;
    await expect(within(0, () => createNoteAction({ streamId: S, body: 'still signed in', positionSeconds: 1 }))).rejects.toThrow();
    expect(await countNotes()).toBe(0);
    expect(Number((await sql`SELECT reserved_bytes FROM note_storage_budget`)[0]!.reserved_bytes)).toBe(0);
  });
  it('denies private budget access to API and scoped automation roles', async () => {
    for (const role of ['anon','authenticated','grok_second_pass','subtitle_runner']) {
      const rows = await sql`SELECT has_table_privilege(${role},${`${ns}.note_storage_budget`},'SELECT,INSERT,UPDATE,DELETE') AS granted`;
      expect(rows[0]!.granted).toBe(false);
    }
    expect((await sql`SELECT relrowsecurity FROM pg_class WHERE oid=${`${ns}.note_storage_budget`}::regclass`)[0]!.relrowsecurity).toBe(true);
  });
  it('covers incompressible maximum-length UTF-8 bodies within the per-note physical allowance', async () => {
    const before = Number((await sql`SELECT pg_total_relation_size(${`${ns}.stream_note`}) AS bytes`)[0]!.bytes);
    await sql`INSERT INTO stream_note(user_id,stream_id,body)
      SELECT ${A}::uuid,${S}::uuid,
        (SELECT string_agg(chr(19968+floor(random()*20991)::int),'') FROM generate_series(1,2000))
      FROM generate_series(1,100)`;
    const after = Number((await sql`SELECT pg_total_relation_size(${`${ns}.stream_note`}) AS bytes`)[0]!.bytes);
    expect(Number((await sql`SELECT max(octet_length(body)) AS bytes FROM stream_note`)[0]!.bytes)).toBe(6000);
    expect(after-before).toBeLessThanOrEqual(100*NOTE_RESERVED_BYTES);
  });
});

describe('OAuth uniqueness and account deletion integrity', () => {
  it('creates both distinct identities that request the same username', async () => {
    const ids: [string, string] = [randomUUID(), randomUUID()];
    await sql`INSERT INTO auth_users(id) VALUES (${ids[0]}::uuid),(${ids[1]}::uuid)`;
    const coordinated = simultaneousSignupDatabases();
    const result = await Promise.all(ids.map((id, i) => getOrCreateProfile(createPostgresProfileStore(coordinated[i]!), { id, email: 'viewer@example.test' }, 'ja')));
    expect(result[0]!.profile.id).not.toBe(result[1]!.profile.id);
    const users = await sql`SELECT username FROM user_profile WHERE supabase_user_id IN (${ids[0]}::uuid,${ids[1]}::uuid)`;
    expect(new Set(users.map((r) => r.username)).size).toBe(2);
  });
  it('coalesces two first callbacks for the same identity without duplicate profiles', async () => {
    const id = randomUUID(); await sql`INSERT INTO auth_users VALUES (${id}::uuid)`;
    const result = await Promise.all(simultaneousSignupDatabases().map((db) => getOrCreateProfile(createPostgresProfileStore(db), { id, email: 'same@example.test' }, 'en')));
    expect(result[0]!.profile.id).toBe(result[1]!.profile.id);
    expect(Number((await sql`SELECT count(*)::int AS n FROM user_profile WHERE supabase_user_id=${id}::uuid`)[0]!.n)).toBe(1);
  });
  it('preserves legacy orphans, enforces new foreign keys, and keeps validation visibly pending', async () => {
    expect((await sql`SELECT id FROM user_profile WHERE id=${LEGACY}::uuid`)).toHaveLength(1);
    expect((await sql`SELECT id FROM listening_event WHERE user_id=${ORPHAN}::uuid`)).toHaveLength(1);
    // Updating an unrelated field on an old orphan remains possible.
    await sql`UPDATE user_profile SET display_name='Retained' WHERE id=${LEGACY}::uuid`;
    const constraints = await sql`SELECT convalidated FROM pg_constraint WHERE conrelid IN (${`${ns}.user_profile`}::regclass,${`${ns}.listening_event`}::regclass) AND contype='f'`;
    expect(constraints).toHaveLength(2); expect(constraints.every((r) => r.convalidated === false)).toBe(true);
    await expect(sql`INSERT INTO listening_event(user_id,track_key) VALUES (${randomUUID()}::uuid,'orphan+1')`).rejects.toThrow();
    await expect(getOrCreateProfile(createPostgresProfileStore(databases[0]!), { id: randomUUID(), email: 'orphan@test' }, 'en')).rejects.toThrow();
  });
  it('hard deletion cascades notes/history/playlist items, preserves another account and prevents a delayed callback', async () => {
    await seedNotes(A, 1); await seedNotes(B, 1);
    await sql`INSERT INTO listening_event(user_id,track_key) VALUES (${A}::uuid,'a+0'),(${B}::uuid,'b+0')`;
    await sql`INSERT INTO user_playlist(id,user_id,share_token) VALUES (${A}::uuid,${A}::uuid,'shared-a'),(${B}::uuid,${B}::uuid,'shared-b')`;
    await sql`INSERT INTO user_playlist_item(playlist_id) VALUES (${A}::uuid),(${B}::uuid)`;
    await sql`DELETE FROM auth_users WHERE id=${A}::uuid`;
    for (const table of ['stream_note','listening_event','user_playlist']) {
      expect(Number((await sql.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE user_id=$1`, [A]))[0]!.n)).toBe(0);
      expect(Number((await sql.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE user_id=$1`, [B]))[0]!.n)).toBe(1);
    }
    expect(await sql`SELECT * FROM user_playlist_item WHERE playlist_id=${A}::uuid`).toHaveLength(0);
    await expect(getOrCreateProfile(createPostgresProfileStore(databases[1]!), { id: A, email: 'account_a@example.test' }, 'en')).rejects.toThrow();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await within(1, () => recordPlay({ userId: A, trackKey: 'late+0' }))).toBe(false);
    warning.mockRestore();
    await sql`DELETE FROM auth_users WHERE id=${A}::uuid`; // retry by captured ID
    const fresh = randomUUID(); await sql`INSERT INTO auth_users VALUES (${fresh}::uuid)`;
    const account = await getOrCreateProfile(createPostgresProfileStore(databases[1]!), { id: fresh, email: 'account_a@example.test' }, 'en');
    expect(account.profile.id).not.toBe(A);
  });
  it('a note committed during an in-flight Auth deletion cannot survive its cascade', async () => {
    const writer = await held((tx) => context.run(tx, () => allocateNote(note())));
    const deleting = clients[1]!`DELETE FROM auth_users WHERE id=${A}::uuid`.execute();
    writer.release(); await writer.task; await deleting;
    expect(await countNotes()).toBe(0);
  });
  it('a stale JWT-style session cannot allocate after the Auth deletion commits', async () => {
    const deletion = await held(async (tx) => { await tx.execute(schemaSqlDeleteAuth(A)); });
    const stale = within(1, () => createNoteAction({ streamId: S, body: 'stale token', positionSeconds: null }));
    deletion.release(); await deletion.task; await expect(stale).rejects.toThrow();
    expect(await countNotes()).toBe(0);
  });
  it('an in-flight listening writer cannot survive a racing Auth cascade', async () => {
    const writer = await held((tx) => context.run(tx, () => recordPlay({ userId: A, trackKey: 'racing+0' })));
    const deleting = clients[1]!`DELETE FROM auth_users WHERE id=${A}::uuid`.execute();
    writer.release(); expect(await writer.task).toBe(true); await deleting;
    expect(await sql`SELECT id FROM listening_event WHERE user_id=${A}::uuid`).toHaveLength(0);
  });
  it('operator completion refuses existing Auth/mismatched IDs and safely repeats after hard deletion', async () => {
    const complete = async (authId: string, profileId: string) => {
      const source = readFileSync(new URL('../../../../scripts/release/complete-account-deletion.sql', import.meta.url),'utf8')
        .replaceAll('public.',`${ns}.`).replaceAll('auth.users',`${ns}.auth_users`)
        .replaceAll(":'auth_user_id'",`'${authId}'`).replaceAll(":'profile_id'",`'${profileId}'`);
      try { await sql.unsafe(source); } catch (error) { await sql.unsafe('ROLLBACK'); throw error; }
    };
    await expect(complete(A,A)).rejects.toThrow('Auth identity still exists');
    await sql`DELETE FROM auth_users WHERE id=${A}::uuid`;
    await expect(complete(A,B)).rejects.toThrow('do not match');
    await complete(A,A); await complete(A,A);
    expect(await sql`SELECT id FROM user_profile WHERE id=${B}::uuid`).toHaveLength(1);
  });
  it('read-only operator preflight verifies the captured pair and refuses oversized historical accounts', async () => {
    const preflight = async (profileId: string) => {
      const source = readFileSync(new URL('../../../../scripts/release/account-deletion-preflight.sql', import.meta.url),'utf8')
        .replaceAll('public.',`${ns}.`).replaceAll(":'auth_user_id'",`'${A}'`).replaceAll(":'profile_id'",`'${profileId}'`);
      try { await sql.unsafe(source); } catch (error) { await sql.unsafe('ROLLBACK'); throw error; }
    };
    await preflight(A);
    await expect(preflight(B)).rejects.toThrow('pair must be verified');
    await seedNotes(A,10001);
    await expect(preflight(A)).rejects.toThrow('preflight budget');
    expect(await countNotes()).toBe(10001);
  });
});

// This helper stays within the randomly named local schema, never provider Auth.
function schemaSqlDeleteAuth(id: string) { return querySql`DELETE FROM auth_users WHERE id=${id}::uuid`; }
