import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { integer, text, uuid, jsonb, numeric, timestamp, boolean, pgSchema } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from './index';
import {
  typeManifestFingerprint, typeManifestTarget, parseTypeManifest, typeManifestLearner, resetLearnedTypeManifests, webTypeMap,
  type TypeManifest,
} from './type-manifest';
import { compactManifest } from '../scripts/type-manifest-compact.mjs';

const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw new Error('Explicit TSUKIMI_TEST_DATABASE_URL is required.');
const url = new URL(rawUrl);
if (!['postgres:', 'postgresql:'].includes(url.protocol)
  || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  || url.pathname !== '/tsukimi_pr_test' || url.search || url.hash) throw new Error('Refusing non-isolated test database.');
const ns = `types_${randomUUID().replaceAll('-', '')}`;
const pg = postgres(rawUrl, { max: 1, prepare: false, connect_timeout: 5 });
const clients: postgres.Sql[] = [];
const table = pgSchema(ns).table('parity', { id: integer().primaryKey(), texts: text().array(), ids: uuid().array(),
  nums: integer().array(), nested: text().array().array(), doc: jsonb(), amount: numeric(),
  stamp: timestamp({ withTimezone: true }), yes: boolean() });
const row = { id: 1, texts: ['日本語', 'a,b', 'a"b', 'a\\b', 'NULL', ''], ids: [randomUUID()],
  nums: [1, 0, -3], nested: [['a', 'b'], ['c', 'd']], doc: { emoji: '🦊', n: null },
  amount: '123456789012345.1234', stamp: new Date('2026-09-13T00:00:00Z'), yes: true };
let manifest: TypeManifest;
async function capture(): Promise<TypeManifest> {
  const [identity] = await pg`SELECT current_database() AS database, current_setting('server_version_num')::int AS version`;
  const types = await pg<{ oid: number; typarray: number }[]>`SELECT b.oid, b.typarray FROM pg_catalog.pg_type a
    LEFT JOIN pg_catalog.pg_type b ON b.oid=a.typelem WHERE a.typcategory='A' GROUP BY b.oid,b.typarray ORDER BY b.oid`;
  const m: TypeManifest = { format: 1, driver: 'postgres@3.4.5', target: typeManifestTarget(rawUrl!),
    database: identity!.database, serverVersion: identity!.version, types: [...types], fingerprint: '' };
  m.fingerprint = typeManifestFingerprint(m); expect(parseTypeManifest(JSON.stringify(m), rawUrl!)).toEqual(m); return m;
}
function open(seed?: TypeManifest, options: postgres.Options<{}> = {}, factory = postgres) {
  const queries: { id: number; query: string }[] = [];
  const client = factory(rawUrl!, { max: 3, prepare: false, connect_timeout: 5, type_manifest: seed,
    ...options, debug: (id, query) => queries.push({ id, query }) });
  clients.push(client); return { client, queries };
}
const bootstraps = (queries: { id: number; query: string }[]) => queries.filter((q) => q.query.includes('pg_catalog.pg_type a'));
const stats = (client: postgres.Sql) => (client.options as unknown as {
  shared: { typeManifestStats?: { checks: number; hits: number; fallbacks: number; rows: number } };
}).shared.typeManifestStats;
beforeAll(async () => {
  await pg.unsafe(`CREATE SCHEMA ${ns}; CREATE TYPE ${ns}.mood AS ENUM ('日本語','NULL');
    CREATE TABLE ${ns}.parity(id int PRIMARY KEY,texts text[],ids uuid[],nums int[],nested text[][],
      doc jsonb,amount numeric,stamp timestamptz,yes boolean)`);
  manifest = await capture();
});
afterAll(async () => { for (const c of clients) await c.end({ timeout: 5 }); await pg.unsafe(`DROP SCHEMA ${ns} CASCADE`); await pg.end(); });

describe('validated array manifest with real PostgreSQL', () => {
  it.each(['discovery', 'seeded'] as const)('%s preserves actual Drizzle writes and returned types', async (mode) => {
    const { client, queries } = open(mode === 'seeded' ? manifest : undefined);
    const db = drizzle(client);
    await db.insert(table).values(row).onConflictDoUpdate({ target: table.id, set: row });
    expect((await db.select().from(table))[0]).toEqual(row);
    for (const texts of [[], null, ['NULL', '{},"\\']]) {
      await db.update(table).set({ texts }); expect((await db.select({ texts: table.texts }).from(table))[0]!.texts).toEqual(texts);
    }
    const values = await client.unsafe(`SELECT ARRAY['日本語','NULL']::${ns}.mood[] AS a,
      ARRAY['NULL',NULL]::text[] AS n, NULL::text[] AS z`);
    expect(values[0]!.a).toEqual(['日本語', 'NULL']);
    // Preserve the pinned driver's existing null-element behavior, not a parser change.
    expect(values[0]!.n).toEqual(['NULL', 'NULL']); expect(values[0]!.z).toBeNull();
    const setup = bootstraps(queries); expect(setup).toHaveLength(1);
    const returned = await pg.unsafe(setup[0]!.query);
    expect(returned.length).toBe(mode === 'seeded' ? 1 : manifest.types.length);
    if (mode === 'seeded') expect(returned[0]).toEqual({ oid: 0, typarray: 0 });
  });

  it('seeds from a compact (format 2) manifest of the real catalogue', async () => {
    const compact = JSON.stringify(compactManifest(manifest));
    expect(compact.length).toBeLessThan(5_100);
    const decoded = parseTypeManifest(compact, rawUrl!);
    expect(decoded).toEqual(manifest);
    const { client, queries } = open(decoded);
    expect((await client`SELECT ARRAY[1,2]::int4[] AS a`)[0]!.a).toEqual([1, 2]);
    const setup = bootstraps(queries); expect(setup).toHaveLength(1);
    expect((await pg.unsafe(setup[0]!.query)).length).toBe(1); // The sentinel: a seed hit.
  });

  it('validates every cold socket and idle reconnect before returning arrays', async () => {
    const { client, queries } = open(manifest, { idle_timeout: 1 });
    for (let round = 0; round < 2; round++) {
      const rows = await Promise.all(Array.from({ length: 3 }, () => client`SELECT ARRAY['日本語','a,b']::text[] AS a, pg_sleep(0.03)`));
      for (const r of rows) expect(r[0]!.a).toEqual(['日本語', 'a,b']);
      expect(bootstraps(queries)).toHaveLength((round + 1) * 3);
      expect(stats(client)).toEqual({ checks: (round + 1) * 3, hits: (round + 1) * 3,
        fallbacks: 0, rows: (round + 1) * 3 });
      if (round === 0) await new Promise((r) => setTimeout(r, 1250));
    }
    expect(new Set(bootstraps(queries).map((q) => q.id)).size).toBe(3);
  });

  it('retains validation on lifetime-only reconnects with no idle timeout', async () => {
    const { client, queries } = open(manifest, { max: 1, idle_timeout: 0, max_lifetime: 1 });
    await client`SELECT ARRAY[1,2]::int[] AS a`; await new Promise((r) => setTimeout(r, 1250));
    expect((await client`SELECT ARRAY[1,2]::int[] AS a`)[0]!.a).toEqual([1, 2]);
    expect(bootstraps(queries)).toHaveLength(2);
    expect(stats(client)).toEqual({ checks: 2, hits: 2, fallbacks: 0, rows: 2 });
  });

  it.each(['database', 'serverVersion'] as const)('discovers normally on %s mismatch', async (key) => {
    const wrong = { ...manifest, [key]: key === 'database' ? 'restored' : manifest.serverVersion + 1 };
    wrong.fingerprint = typeManifestFingerprint(wrong);
    const { client, queries } = open(wrong);
    expect((await client`SELECT ARRAY['ok']::text[] AS a`)[0]!.a).toEqual(['ok']);
    expect((await pg.unsafe(bootstraps(queries)[0]!.query)).length).toBe(manifest.types.length);
    expect(stats(client)).toEqual({ checks: 1, hits: 0, fallbacks: 1, rows: manifest.types.length });
  });

  it('warns only once per client when repeated sockets need fallback', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const wrong = { ...manifest, fingerprint: '0'.repeat(32) };
      const { client } = open(wrong, { max: 1, idle_timeout: 1 });
      await client`SELECT ARRAY['first']::text[] AS a`;
      await new Promise((r) => setTimeout(r, 1250));
      expect((await client`SELECT ARRAY['second']::text[] AS a`)[0]!.a).toEqual(['second']);
      expect(stats(client)).toEqual({ checks: 2, hits: 0, fallbacks: 2, rows: manifest.types.length * 2 });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('[db:type-map] catalog mismatch; retaining discovery for this client');
    } finally { warn.mockRestore(); }
  });

  it('preserves explicit metadata-only fetch_types:false semantics', async () => {
    const { client, queries } = open(manifest, { fetch_types: false });
    expect((await client`SELECT 42 AS value`)[0]!.value).toBe(42);
    expect(bootstraps(queries)).toHaveLength(0);
    expect(stats(client)).toBeUndefined();
  });

  it('falls back after a migration and after restoring a type with a different OID', async () => {
    const { client, queries } = open(manifest, { max: 1, idle_timeout: 1 });
    await client.unsafe(`SELECT ARRAY['日本語']::${ns}.mood[] AS a`);
    await pg.unsafe(`DROP TYPE ${ns}.mood; CREATE TYPE ${ns}.mood AS ENUM ('restored');`);
    await new Promise((r) => setTimeout(r, 1250));
    expect((await client.unsafe(`SELECT ARRAY['restored']::${ns}.mood[] AS a`))[0]!.a).toEqual(['restored']);
    expect(bootstraps(queries)).toHaveLength(2);
    expect((await pg.unsafe(bootstraps(queries).at(-1)!.query)).length).toBeGreaterThan(1);
    manifest = await capture();
  });

  it('learns the catalogue after a migration, so later sockets and clients validate again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetLearnedTypeManifests();
    try {
      const learn = vi.fn(typeManifestLearner(manifest));
      const { client } = open(manifest, { max: 1, idle_timeout: 1, type_manifest_learn: learn });
      expect((await client`SELECT ARRAY[1]::int4[] AS a`)[0]!.a).toEqual([1]);
      await pg.unsafe(`CREATE TABLE ${ns}.migrated(id int)`); // A new row type and its array type.
      await new Promise((r) => setTimeout(r, 1250));
      expect((await client`SELECT ARRAY[2]::int4[] AS a`)[0]!.a).toEqual([2]);
      const after = await capture();
      expect(learn).toHaveBeenCalledTimes(1);
      // The JavaScript fingerprint of the discovered rows is the server's own.
      expect(learn.mock.results[0]!.value).toEqual(after);
      await new Promise((r) => setTimeout(r, 1250));
      expect((await client`SELECT ARRAY[3]::int4[] AS a`)[0]!.a).toEqual([3]);
      expect(stats(client)).toEqual({ checks: 3, hits: 2, fallbacks: 1, rows: 2 + after.types.length });
      // The next client (on Workers, the next request) starts from the learned catalogue.
      const next = open(learn.mock.results[0]!.value as TypeManifest, { type_manifest_learn: learn });
      expect((await next.client`SELECT ARRAY['ok']::text[] AS a`)[0]!.a).toEqual(['ok']);
      expect(stats(next.client)).toEqual({ checks: 1, hits: 1, fallbacks: 0, rows: 1 });
      expect(learn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('[db:type-map] catalog changed; validating against the discovered catalogue');
      manifest = after;
    } finally {
      warn.mockRestore();
      resetLearnedTypeManifests();
    }
  });

  it('lets clients created before a learn discover, and clients created after it hit', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetLearnedTypeManifests();
    vi.stubEnv('WEB_STATIC_TYPE_MAP_ENABLED', '1');
    vi.stubEnv('WEB_STATIC_TYPE_MAP_MANIFEST', JSON.stringify(manifest));
    try {
      const early = Array.from({ length: 3 }, () => webTypeMap(rawUrl!)!);
      await pg.unsafe(`CREATE TABLE ${ns}.concurrent(id int)`);
      const clients = early.map((map) => open(map.manifest, { max: 1, type_manifest_learn: map.learn }).client);
      await Promise.all(clients.map((c) => c`SELECT ARRAY[1]::int4[] AS a`));
      for (const c of clients) expect(stats(c)).toMatchObject({ checks: 1, hits: 0, fallbacks: 1 });
      const after = await capture();
      const late = webTypeMap(rawUrl!)!;
      expect(late.manifest).toEqual(after);
      const { client } = open(late.manifest, { max: 1, type_manifest_learn: late.learn });
      expect((await client`SELECT ARRAY['late']::text[] AS a`)[0]!.a).toEqual(['late']);
      expect(stats(client)).toEqual({ checks: 1, hits: 1, fallbacks: 0, rows: 1 });
      manifest = after;
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
      resetLearnedTypeManifests();
    }
  });

  it('keeps discovering when the learner declines, and when it throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const wrong = { ...manifest, fingerprint: '0'.repeat(32) };
      for (const learn of [vi.fn(() => undefined), vi.fn(() => { throw new Error('boom'); })]) {
        const { client } = open(wrong, { max: 1, idle_timeout: 1, type_manifest_learn: learn });
        expect((await client`SELECT ARRAY['a']::text[] AS a`)[0]!.a).toEqual(['a']);
        await new Promise((r) => setTimeout(r, 1250));
        expect((await client`SELECT ARRAY['b']::text[] AS a`)[0]!.a).toEqual(['b']);
        expect(learn).toHaveBeenCalledTimes(2);
        expect(client.options.type_manifest).toBe(wrong);
        expect(stats(client)).toMatchObject({ checks: 2, hits: 0, fallbacks: 2 });
      }
    } finally { warn.mockRestore(); }
  });

  it('works through the application createDb adapter and leaves default clients on discovery', async () => {
    const db = createDb(rawUrl!, { typeManifest: manifest, max: 1 }); clients.push(db.$client);
    expect((await db.select({ ids: table.ids }).from(table))[0]!.ids).toEqual(row.ids);
    const plain = createDb(rawUrl!, { max: 1 }); clients.push(plain.$client);
    expect(plain.$client.options.type_manifest).toBeNull();
    expect((await plain.select({ ids: table.ids }).from(table))[0]!.ids).toEqual(row.ids);
  });

  it('also patches the CommonJS entry used by Node consumers', async () => {
    const cjs = createRequire(import.meta.url)('postgres') as typeof postgres;
    const { client, queries } = open(manifest, {}, cjs);
    expect((await client`SELECT ARRAY['CJS']::text[] AS a`)[0]!.a).toEqual(['CJS']);
    expect((await pg.unsafe(bootstraps(queries)[0]!.query))).toEqual([{ oid: 0, typarray: 0 }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const learn = vi.fn(typeManifestLearner({ ...manifest, fingerprint: '0'.repeat(32) }));
      const stale = open({ ...manifest, fingerprint: '0'.repeat(32) }, { max: 1, type_manifest_learn: learn }, cjs);
      expect((await stale.client`SELECT ARRAY['CJS']::text[] AS a`)[0]!.a).toEqual(['CJS']);
      expect(learn).toHaveBeenCalledTimes(1);
      expect(stale.client.options.type_manifest).toEqual(manifest);
    } finally {
      warn.mockRestore();
      resetLearnedTypeManifests();
    }
  });
});
