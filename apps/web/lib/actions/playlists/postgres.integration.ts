import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { getTableColumns } from 'drizzle-orm';
import * as schema from '@tsukimi/db/schema';
import type { DB } from '@tsukimi/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const routing = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: routing.getDb }));
// Deliberately admit every process-level attempt: this suite must establish the
// SQL cap independently of a warm instance's in-memory bucket. No SQL is mocked.
vi.mock('@/lib/security/rate-limit', () => ({ consume: () => ({ allowed: true }) }));
import { addBoundedPlaylistItem, createBoundedPlaylist, importResolvedPlaylist } from './shared';
import { recordPlay } from '@/lib/listening-history/queries';

const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw new Error('TSUKIMI_TEST_DATABASE_URL is required; production DATABASE_URL is never used.');
const url = new URL(rawUrl);
if (!['postgres:', 'postgresql:'].includes(url.protocol)
  || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  || url.pathname !== '/tsukimi_pr_test' || url.search || url.hash) {
  throw new Error('Refusing non-loopback, unexpected-database or parameterized integration URL.');
}
const schemaName = `pr_test_${randomUUID().replaceAll('-', '')}`;
const clients = [0, 1].map(() => postgres(rawUrl, {
  max: 1, prepare: false, ssl: false, connect_timeout: 5,
  connection: { search_path: schemaName, statement_timeout: 5000, lock_timeout: 1000, idle_in_transaction_session_timeout: 10000 },
}));
const databases = clients.map((client) => drizzle(client, { schema }));
const context = new AsyncLocalStorage<DB>();
const within = <T>(index: number, work: () => Promise<T>) => context.run(databases[index]!, work);
const USER = '00000000-0000-4000-8000-000000000001';
const target = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let created = false;

beforeAll(async () => {
  routing.getDb.mockImplementation(() => {
    const db = context.getStore();
    if (!db) throw new Error('Writer called outside an explicit test connection.');
    return db;
  });
  await clients[0]!.unsafe(`CREATE SCHEMA ${schemaName}`);
  created = true;
  // Thin referenced entities; the three writer tables retain their actual
  // columns, uniqueness, target XOR and ordered-history indexes. Schema parity
  // assertions below prevent Drizzle's explicit INSERT columns from drifting.
  await clients[0]!.unsafe(`
    CREATE TABLE user_profile (id uuid PRIMARY KEY);
    CREATE TABLE performance (id uuid PRIMARY KEY);
    CREATE TABLE stream (id uuid PRIMARY KEY);
    CREATE TABLE clip_video (id uuid PRIMARY KEY);
    CREATE TABLE user_playlist (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES user_profile(id) ON DELETE CASCADE,
      playlist_type text NOT NULL CHECK(playlist_type IN ('stream','music','clip')), name text NOT NULL, description text,
      visibility text NOT NULL DEFAULT 'private' CHECK(visibility IN ('private','unlisted')),
      share_token text, published_at timestamptz, import_source text NOT NULL DEFAULT 'manual',
      display_order integer NOT NULL DEFAULT 0, repeat_mode text NOT NULL DEFAULT 'all',
      shuffle_enabled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(user_id,playlist_type,name)
    );
    CREATE UNIQUE INDEX user_playlist_share_token_unique ON user_playlist(share_token) WHERE share_token IS NOT NULL;
    CREATE INDEX user_playlist_user_type_order_idx ON user_playlist(user_id,playlist_type,display_order);
    CREATE TABLE user_playlist_item (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), playlist_id uuid NOT NULL REFERENCES user_playlist(id) ON DELETE CASCADE,
      stream_id uuid REFERENCES stream(id) ON DELETE CASCADE, performance_id uuid REFERENCES performance(id) ON DELETE CASCADE,
      clip_video_id uuid REFERENCES clip_video(id) ON DELETE CASCADE, display_order integer NOT NULL DEFAULT 0,
      added_at timestamptz NOT NULL DEFAULT now(),
      CHECK((stream_id IS NOT NULL)::int+(performance_id IS NOT NULL)::int+(clip_video_id IS NOT NULL)::int=1)
    );
    CREATE UNIQUE INDEX user_playlist_item_stream_unique ON user_playlist_item(playlist_id,stream_id) WHERE stream_id IS NOT NULL;
    CREATE UNIQUE INDEX user_playlist_item_performance_unique ON user_playlist_item(playlist_id,performance_id) WHERE performance_id IS NOT NULL;
    CREATE UNIQUE INDEX user_playlist_item_clip_unique ON user_playlist_item(playlist_id,clip_video_id) WHERE clip_video_id IS NOT NULL;
    CREATE INDEX user_playlist_item_playlist_order_idx ON user_playlist_item(playlist_id,display_order);
    CREATE TABLE listening_event (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, song_id uuid, performance_id uuid,
      track_key text, played_at timestamptz NOT NULL DEFAULT now(), duration_ms integer
    );
    CREATE INDEX listening_event_user_played_idx ON listening_event(user_id,played_at DESC);
    CREATE INDEX listening_event_user_performance_idx ON listening_event(user_id,performance_id);
  `);
  for (const [name, table] of Object.entries({ user_playlist: schema.userPlaylist, user_playlist_item: schema.userPlaylistItem, listening_event: schema.listeningEvent })) {
    const columns = await clients[0]!.unsafe('SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2', [schemaName, name]);
    expect(columns.map((row) => row.column_name).sort()).toEqual(Object.values(getTableColumns(table)).map((column) => column.name).sort());
  }
  const pids = await Promise.all(clients.map((client) => client`SELECT pg_backend_pid() AS pid`));
  expect(pids[0]![0]!.pid).not.toEqual(pids[1]![0]!.pid);
}, 30000);
beforeEach(async () => {
  await clients[0]!.unsafe(`TRUNCATE user_playlist_item,user_playlist,listening_event,performance,stream,user_profile CASCADE;
    INSERT INTO user_profile VALUES ('${USER}');
    INSERT INTO performance SELECT ('10000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid FROM generate_series(1,260) n;
    INSERT INTO stream SELECT id FROM performance;`);
});
afterAll(async () => {
  try { if (created) await clients[0]!.unsafe(`DROP SCHEMA ${schemaName} CASCADE`); }
  finally { await Promise.all(clients.map((client) => client.end({ timeout: 1 }))); }
});
async function count(table: 'user_playlist' | 'user_playlist_item' | 'listening_event') {
  return Number((await clients[0]!.unsafe(`SELECT count(*)::int AS n FROM ${table}`))[0]!.n);
}
async function seedPlaylists(type: 'music' | 'stream') {
  await clients[0]!.unsafe('INSERT INTO user_playlist(user_id,playlist_type,name,display_order) SELECT $1::uuid,$2,\'seed-\'||n,n FROM generate_series(1,49) n', [USER, type]);
}
const imported = (type: 'music' | 'stream', playlistId: string, ids: string[]) => ({
  playlistType: type, name: 'import', description: null, repeatMode: 'off' as const,
  shuffleEnabled: false, importSource: 'json' as const,
  target: { mode: 'append' as const, playlistId }, itemIds: ids,
});

describe('real PostgreSQL allocation boundaries', () => {
  it.each(['music', 'stream'] as const)('concurrent creates cannot allocate the 51st %s playlist', async (type) => {
    await seedPlaylists(type);
    const results = await Promise.all([
      within(0, () => createBoundedPlaylist(USER, type, 'a')),
      within(1, () => createBoundedPlaylist(USER, type, 'b')),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await count('user_playlist')).toBe(50);
    expect((await within(1, () => createBoundedPlaylist(USER, type, 'c'))).ok).toBe(false);
  });

  it('a contending writer fails promptly and a later statement sees the committed final slot', async () => {
    await seedPlaylists('music');
    let release!: () => void;
    let acquired!: () => void;
    let failed!: (reason: unknown) => void;
    const resume = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve, reject) => { acquired = resolve; failed = reject; });
    const writer = databases[0]!.transaction(async (tx) => {
      const result = await context.run(tx as unknown as DB, () => createBoundedPlaylist(USER, 'music', 'last'));
      acquired();
      await resume;
      return result;
    });
    void writer.catch(failed);
    await ready;
    try {
      expect(await within(1, () => createBoundedPlaylist(USER, 'music', 'contender')))
        .toMatchObject({ ok: false, error: 'actionError.playlistBusy' });
    } finally { release(); }
    expect((await writer).ok).toBe(true);
    expect((await within(1, () => createBoundedPlaylist(USER, 'music', 'contender'))).ok).toBe(false);
    expect(await count('user_playlist')).toBe(50);
  });

  it.each([['music', 200], ['stream', 50]] as const)('mixed add/import respects the %s item cap', async (type, cap) => {
    const createdPlaylist = await within(0, () => createBoundedPlaylist(USER, type, 'items'));
    if (!createdPlaylist.ok) throw new Error(createdPlaylist.error);
    const id = createdPlaylist.data;
    const column = type === 'music' ? 'performance_id' : 'stream_id';
    await clients[0]!.unsafe(`INSERT INTO user_playlist_item(playlist_id,${column},display_order)
      SELECT $1::uuid,('10000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,n FROM generate_series(1,$2::int) n`, [id, cap - 1]);
    await Promise.all([
      within(0, () => addBoundedPlaylistItem(USER, id, type, target(cap))),
      within(1, () => importResolvedPlaylist(USER, imported(type, id, [target(cap + 1), target(cap + 2)]))),
    ]);
    expect(await count('user_playlist_item')).toBe(cap);
    expect((await within(1, () => addBoundedPlaylistItem(USER, id, type, target(1)))).ok).toBe(true);
    expect(await count('user_playlist_item')).toBe(cap);
    expect((await within(0, () => importResolvedPlaylist(USER, imported(type, randomUUID(), [target(1)])))).ok).toBe(false);
    expect(await count('user_playlist')).toBe(1);
  });

  it.each([999, 1000, 1001])('recycles slots without growing a %i-row history beyond its bound', async (size) => {
    await clients[0]!.unsafe("INSERT INTO listening_event(user_id,track_key,played_at) SELECT $1::uuid,'old-'||n,now()-interval '1 day'-n*interval '1 second' FROM generate_series(1,$2::int) n", [USER, size]);
    const results = await Promise.all([
      within(0, () => recordPlay({ userId: USER, trackKey: 'fresh-a' })),
      within(1, () => recordPlay({ userId: USER, trackKey: 'fresh-b' })),
    ]);
    expect(results.some(Boolean)).toBe(true);
    expect(await count('listening_event')).toBe(Math.max(1000, size));
    const acceptedKey = results[0] ? 'fresh-a' : 'fresh-b';
    expect(await within(1, () => recordPlay({ userId: USER, trackKey: acceptedKey }))).toBe(false);
  });

  it('enforces sixty accepted writes across connections with process admission bypassed', async () => {
    for (let n = 0; n < 60; n += 1) {
      expect(await within(n % 2, () => recordPlay({ userId: USER, trackKey: `track-${n}` }))).toBe(true);
    }
    expect(await Promise.all([
      within(0, () => recordPlay({ userId: USER, trackKey: 'overflow-a' })),
      within(1, () => recordPlay({ userId: USER, trackKey: 'overflow-b' })),
    ])).toEqual([false, false]);
    expect(await count('listening_event')).toBe(60);
  });
});
