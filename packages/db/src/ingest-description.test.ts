import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyChannelSnapshot } from './ingest';
const pg = new PGlite();
const db = drizzle(pg);
const id = '00000000-0000-4000-8000-000000000001';
beforeAll(async () => {
  await pg.exec(
    'CREATE TABLE channel (id uuid PRIMARY KEY, primary_platform text, description text, updated_at timestamptz);',
  );
  // This test isolates profile ownership; real lifecycle locking is exercised by the PostgreSQL suite.
  await pg.exec(`CREATE FUNCTION youtube_snapshot_state_v2(jsonb,uuid) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{"active":false,"rows":[]}'::jsonb $$;`);
  await pg.query("INSERT INTO channel VALUES ($1, 'youtube', NULL, NULL)", [id]);
});
afterAll(async () => {
  await pg.close();
});
const apply = (platform: 'youtube' | 'twitch', description: string) =>
  applyChannelSnapshot(db as never, {
    channelId: id,
    platform,
    channelMeta: { description },
    streams: [],
    skipOrphanReconciliation: true,
  });

describe('description primary-platform ownership', () => {
  it('alternating secondary snapshots cannot overwrite the primary description or churn its row', async () => {
    await apply('youtube', 'Primary bio');
    const first = (await pg.query('SELECT description, xmin::text AS version FROM channel'))
      .rows[0];
    await apply('twitch', 'Secondary bio');
    await apply('youtube', 'Primary bio');
    expect(
      (await pg.query('SELECT description, xmin::text AS version FROM channel')).rows[0],
    ).toEqual(first);
    await apply('youtube', 'Updated primary bio');
    expect((await pg.query<{ description: string }>('SELECT description FROM channel')).rows[0]!.description).toBe(
      'Updated primary bio',
    );
    await pg.query("UPDATE channel SET primary_platform = 'twitch' WHERE id = $1", [id]);
    await apply('twitch', 'New owner');
    await apply('youtube', 'Former owner');
    expect((await pg.query<{ description: string }>('SELECT description FROM channel')).rows[0]!.description).toBe(
      'New owner',
    );
  });
});
