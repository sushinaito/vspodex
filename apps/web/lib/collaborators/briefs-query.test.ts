import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const io = vi.hoisted(() => ({
  queries: [] as { sql: string; params: unknown[] }[],
  execute: (async () => []) as (text: string, params: unknown[]) => Promise<unknown[]>,
  skipBuild: false,
  insideCache: false,
  cache: new Map<string, string>(),
  cacheOptions: [] as unknown[],
  lookup: vi.fn(),
}));
vi.mock('@/lib/cached-query', () => ({
  cachedQuery: (cb: (...args: string[][]) => Promise<unknown>, keys: string[], options: unknown) => {
    io.cacheOptions.push(options);
    return async (...args: string[][]) => {
      const key = JSON.stringify([keys, args]);
      if (io.cache.has(key)) return JSON.parse(io.cache.get(key)!);
      io.insideCache = true;
      try {
        const result = await cb(...args);
        io.cache.set(key, JSON.stringify(result));
        return result;
      } finally { io.insideCache = false; }
    };
  },
}));
vi.mock('@/lib/db/build-time', () => ({ skipBuildTimeQuery: () => io.skipBuild }));
vi.mock('@/lib/streams/collab', async () => ({
  ...await vi.importActual<typeof import('@/lib/streams/collab')>('@/lib/streams/collab'),
  loadCollabLookup: io.lookup,
}));
vi.mock('@tsukimi/db', async () => ({
  ...await vi.importActual<typeof import('@tsukimi/db')>('@tsukimi/db'),
  getDb: () => ({ execute: async (query: SQL) => {
    const compiled = new PgDialect().sqlToQuery(query);
    io.queries.push(compiled);
    return io.execute(compiled.sql, compiled.params);
  } }),
}));
import { getStreamCollaboratorBriefs } from './queries';

interface FixtureDatabase {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  close(): Promise<void>;
}
const dbRequire = createRequire(new URL('../../../../packages/db/package.json', import.meta.url));
const { PGlite } = dbRequire('@electric-sql/pglite') as { PGlite: new () => FixtureDatabase };
const db = new PGlite();
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const names = (result: Awaited<ReturnType<typeof getStreamCollaboratorBriefs>>, host = 1) =>
  (result.get(id(host)) ?? []).map(b => b.displayName);

async function member(n: number, channel = n, event = 100) {
  await db.query(`INSERT INTO stream(id,channel_id) VALUES ($1,$2)`, [id(n), id(channel)]);
  await db.query(`INSERT INTO stream_event_stream VALUES ($1,$2)`, [id(n), id(event)]);
  await db.query(`INSERT INTO stream_classification VALUES ($1)`, [id(n)]);
}
async function llm(channel: number | null, review = 'approved', external: number | null = null) {
  await db.query(`INSERT INTO stream_collaborator VALUES ($1,$2,$3,$4)`, [id(1), channel ? id(channel) : null, external ? id(external) : null, review]);
}

beforeAll(async () => {
  await db.exec(`
    CREATE TABLE channel (id uuid PRIMARY KEY, slug text, display_name text, avatar_url text,
      is_active boolean DEFAULT true, review_status text DEFAULT 'approved');
    CREATE TABLE stream (id uuid PRIMARY KEY, channel_id uuid, title text DEFAULT 'fixture',
      description text, actual_start_at timestamptz DEFAULT '2026-09-20 10:00Z',
      scheduled_start_at timestamptz, created_at timestamptz DEFAULT '2026-09-20 09:00Z',
      actual_end_at timestamptz, is_hidden boolean DEFAULT false,
      platform text DEFAULT 'youtube', platform_video_id text DEFAULT 'video');
    CREATE TABLE stream_event_stream (stream_id uuid PRIMARY KEY, event_id uuid);
    CREATE INDEX ON stream_event_stream(event_id);
    CREATE TABLE stream_classification (stream_id uuid PRIMARY KEY);
    CREATE TABLE stream_collaborator (stream_id uuid, matched_channel_id uuid,
      external_streamer_id uuid, review_status text);
    CREATE TABLE external_streamer (id uuid PRIMARY KEY, display_name text, raw_name text,
      avatar_url text, review_status text);
  `);
  io.execute = async (text, params) => (await db.query(text, params)).rows;
}, 30_000);
beforeEach(async () => {
  io.cache.clear(); io.queries.length = 0; io.skipBuild = false;
  io.lookup.mockReset().mockResolvedValue({ channels: [] });
  await db.exec('TRUNCATE channel, stream, stream_event_stream, stream_classification, stream_collaborator, external_streamer');
  for (let n = 1; n <= 9; n++) {
    await db.query(`INSERT INTO channel(id,slug,display_name,avatar_url) VALUES ($1,$2,$3,$4)`, [id(n), `channel-${n}`, `Channel ${n}`, `avatar-${n}`]);
  }
});
afterAll(() => db.close());

describe('collaborator brief SQL and cache contract', () => {
  it('keeps the six-channel boundary, deduplicates repeated broadcasts and LLM sources', async () => {
    for (let n = 1; n <= 6; n++) await member(n);
    await member(20, 2); await llm(2); await llm(1);
    const result = await getStreamCollaboratorBriefs([id(1), id(2)]);
    expect(names(result)).toEqual(['Channel 2', 'Channel 3', 'Channel 4', 'Channel 5', 'Channel 6']);
    expect(names(result, 2)).toEqual(['Channel 1', 'Channel 3', 'Channel 4', 'Channel 5', 'Channel 6']);
    expect(io.queries).toHaveLength(2);
    expect(io.lookup).not.toHaveBeenCalled();
  });

  it('counts hidden, inactive, pending and out-of-window members when excluding a seven-channel event', async () => {
    for (let n = 1; n <= 7; n++) await member(n);
    await db.exec(`UPDATE stream SET is_hidden=true WHERE id='${id(7)}';
      UPDATE channel SET is_active=false WHERE id='${id(6)}';
      UPDATE channel SET review_status='pending' WHERE id='${id(5)}';
      UPDATE stream SET actual_start_at='2026-09-10 10:00Z' WHERE id='${id(4)}'`);
    await llm(2);
    expect(names(await getStreamCollaboratorBriefs([id(1)]))).toEqual(['Channel 2']);
  });

  it('preserves visibility and organization exclusions after measuring event size', async () => {
    for (let n = 1; n <= 6; n++) await member(n);
    await db.exec(`UPDATE stream SET is_hidden=true WHERE id='${id(2)}';
      UPDATE channel SET is_active=false WHERE id='${id(3)}';
      UPDATE channel SET review_status='pending' WHERE id='${id(4)}';
      UPDATE channel SET slug='vspo-official' WHERE id='${id(5)}';
      UPDATE stream SET platform='twitch', platform_video_id='schedule:fixture' WHERE id='${id(6)}'`);
    expect(names(await getStreamCollaboratorBriefs([id(1)]))).toEqual([]);
  });

  it('preserves strict overlap, six-hour window, and scheduled/created anchor fallbacks', async () => {
    for (let n = 1; n <= 6; n++) await member(n);
    await db.exec(`UPDATE stream SET actual_end_at='2026-09-20 22:00Z' WHERE id='${id(1)}';
      UPDATE stream SET actual_start_at='2026-09-20 09:00Z', actual_end_at='2026-09-20 10:00Z' WHERE id='${id(2)}';
      UPDATE stream SET actual_start_at='2026-09-20 16:00:01Z' WHERE id='${id(3)}';
      UPDATE stream SET actual_start_at='2026-09-20 16:00Z' WHERE id='${id(4)}';
      UPDATE stream SET actual_start_at=NULL, scheduled_start_at='2026-09-20 11:00Z' WHERE id='${id(5)}';
      UPDATE stream SET actual_start_at=NULL, scheduled_start_at=NULL WHERE id='${id(6)}'`);
    expect(names(await getStreamCollaboratorBriefs([id(1)]))).toEqual(['Channel 4', 'Channel 5', 'Channel 6']);
  });

  it('keeps pending LLM identities out unless corroborated, and preserves external approval semantics', async () => {
    await member(1); await member(2);
    await llm(2, 'pending'); await llm(3, 'pending'); await llm(4, 'approved');
    await db.query(`INSERT INTO external_streamer VALUES ($1,NULL,'External fallback','external-avatar','approved'), ($2,'Rejected','raw',NULL,'rejected')`, [id(101), id(102)]);
    // Existing Source A.2 is gated by external identity approval, not sc approval.
    await llm(null, 'pending', 101); await llm(null, 'approved', 101); await llm(null, 'approved', 102);
    expect(names(await getStreamCollaboratorBriefs([id(1)]))).toEqual(['Channel 2', 'Channel 4', 'External fallback']);
  });

  it('drops an approved external whose only link on the host was rejected', async () => {
    await member(1);
    await db.query(`INSERT INTO external_streamer VALUES ($1,'Credited artist','raw',NULL,'approved'), ($2,'Guest','raw',NULL,'approved')`, [id(103), id(104)]);
    await llm(null, 'rejected', 103); await llm(null, 'pending', 104); await llm(null, 'rejected', 104);
    expect(names(await getStreamCollaboratorBriefs([id(1)]))).toEqual(['Guest']);
  });

  it('keeps Source C outside the cached callback and only reads unclassified host text', async () => {
    await member(1); await member(2, 2, 200);
    await db.exec(`DELETE FROM stream_classification WHERE stream_id='${id(1)}';
      UPDATE stream SET description='Playing with @partner' WHERE id='${id(1)}'`);
    io.lookup.mockImplementation(async () => {
      expect(io.insideCache).toBe(false);
      return { channels: [{ channelId: id(3), slug: 'channel-3', displayName: 'Partner', avatarUrl: null, tokens: ['@partner'], chipTokens: ['@partner'] }] };
    });
    expect(names(await getStreamCollaboratorBriefs([id(1), id(2)]))).toEqual(['Partner']);
    const fallback = io.queries[1]!;
    expect(await io.execute(fallback.sql, fallback.params)).toEqual([expect.objectContaining({ id: id(1), description: 'Playing with @partner' })]);
  });

  it('reuses sorted unique keys across JSON cache hits without mixing host sets', async () => {
    await member(1); await member(2);
    const first = await getStreamCollaboratorBriefs([id(2), id(1), id(1), '']);
    const hit = await getStreamCollaboratorBriefs([id(1), id(2)]);
    expect(hit).toEqual(first); expect(io.queries).toHaveLength(2);
    await getStreamCollaboratorBriefs([id(2)]); expect(io.queries).toHaveLength(4);
    expect(io.cacheOptions).toContainEqual({ revalidate: 15, tags: ['streams'] });
  });

  it('does no SQL for empty inputs or placeholder builds', async () => {
    expect(await getStreamCollaboratorBriefs([])).toEqual(new Map());
    io.skipBuild = true;
    expect(await getStreamCollaboratorBriefs([id(1)])).toEqual(new Map());
    expect(io.queries).toEqual([]);
  });

  it('materializes only requested events, once, despite unrelated event history', async () => {
    await member(1); await member(2);
    for (let n = 10; n < 110; n++) await member(n, 3, 200);
    await getStreamCollaboratorBriefs([id(1), id(2)]);
    const query = io.queries[0]!;
    const plan = await db.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${query.sql}`, query.params);
    type PlanNode = { 'Subplan Name'?: string; 'Actual Rows': number; 'Actual Loops': number; Plans?: PlanNode[] };
    const nodes: PlanNode[] = [];
    const walk = (node: PlanNode) => { nodes.push(node); node.Plans?.forEach(walk); };
    walk(plan.rows[0]!['QUERY PLAN'][0]!.Plan);
    expect(nodes.find(n => n['Subplan Name'] === 'CTE relevant_event_members')).toMatchObject({ 'Actual Rows': 2, 'Actual Loops': 1 });
    expect(nodes.find(n => n['Subplan Name'] === 'CTE event_sizes')).toMatchObject({ 'Actual Rows': 1, 'Actual Loops': 1 });
    expect(nodes.some(n => n['Subplan Name']?.startsWith('SubPlan'))).toBe(false);
  });
});
