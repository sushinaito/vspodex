import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

vi.mock('./external-stream-fetch', () => ({ fetchAndUpsertExternalStream: vi.fn() }));
import { loadCandidates } from './refresh-external-streams';

// Reuse the DB package's existing offline PostgreSQL test runtime.
const { PGlite } = createRequire(new URL('../../../../packages/db/package.json', import.meta.url))('@electric-sql/pglite');
const pg = new PGlite();
const dialect = new PgDialect();
const db = { execute: async (sql: SQL) => {
  const query = dialect.sqlToQuery(sql);
  return (await pg.query(query.sql, query.params)).rows;
} } as never;

beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE channel (id text PRIMARY KEY, is_active boolean, review_status text);
    CREATE TABLE stream (id text PRIMARY KEY, channel_id text, status text, is_hidden boolean, actual_start_at timestamptz);
    CREATE TABLE external_streamer (id text PRIMARY KEY, platform text, review_status text);
    CREATE TABLE stream_collaborator (stream_id text, external_streamer_id text);
    CREATE TABLE external_stream (external_streamer_id text, status text, scheduled_start_at timestamptz,
      last_polled_at timestamptz, expires_at timestamptz, actual_start_at timestamptz, created_at timestamptz, platform text, detected_via_stream_id text);
    INSERT INTO channel VALUES ('host', true, 'approved');
    INSERT INTO stream VALUES ('live', 'host', 'live', false, now()), ('ended', 'host', 'ended', false, now());
  `);
});
beforeEach(async () => {
  await pg.exec('TRUNCATE external_stream, stream_collaborator, external_streamer');
});
afterAll(async () => { await pg.close(); });

async function seed(
  id: string,
  platform: string,
  host: string,
  status: string | null,
  { age = 21, pagePlatform = platform, detectedHost = host }:
    { age?: number; pagePlatform?: string; detectedHost?: string | null } = {},
) {
  await pg.query('INSERT INTO external_streamer VALUES ($1, $2, $3)', [id, platform, 'approved']);
  await pg.query('INSERT INTO stream_collaborator VALUES ($1, $2)', [host, id]);
  if (status) await pg.query(`INSERT INTO external_stream VALUES ($1, $2, NULL,
    now() - ($3::text || ' minutes')::interval, now() + interval '1 hour', now(), now(), $4, $5)`, [id, status, age, pagePlatform, detectedHost]);
}

describe('external refresh candidate SQL', () => {
  it('rechecks a future scheduled page on a live host after the existing 20-minute interval', async () => {
    await seed('future-due', 'youtube', 'live', 'scheduled');
    await seed('future-fresh', 'youtube', 'live', 'scheduled', { age: 19 });
    await seed('future-ended-host', 'youtube', 'ended', 'scheduled');
    await pg.exec(`UPDATE external_stream SET actual_start_at = NULL,
      scheduled_start_at = now() + interval '4 hours'`);

    expect((await loadCandidates(db)).map((row) => row.externalStreamerId)).toEqual(['future-due']);
  });

  it('does not let a future scheduled page hide a stale secondary Twitch live page', async () => {
    await seed('live-with-future', 'youtube', 'live', 'live', { pagePlatform: 'twitch' });
    await pg.exec(`INSERT INTO external_stream SELECT external_streamer_id, 'scheduled',
      now() + interval '4 hours', now(), expires_at + interval '6 hours', NULL,
      now(), 'youtube', detected_via_stream_id FROM external_stream`);

    expect((await loadCandidates(db)).map((row) => row.externalStreamerId)).toEqual(['live-with-future']);
  });

  it('refreshes stale Twitch live pages after their host ends, without adding YouTube polls after the host ends', async () => {
    await seed('stale-twitch', 'twitch', 'ended', 'live');
    await seed('fresh-twitch', 'twitch', 'live', 'live', { age: 19 });
    await seed('youtube-live', 'youtube', 'ended', 'live');
    await seed('missing', 'twitch', 'live', null);
    await seed('ended-host-missing', 'twitch', 'ended', null);
    await seed('expired', 'twitch', 'ended', 'live');
    await pg.exec("UPDATE external_stream SET expires_at = now() WHERE external_streamer_id = 'expired'");
    const ids = (await loadCandidates(db)).map((row) => row.externalStreamerId);
    expect(ids.sort()).toEqual(['missing', 'stale-twitch']);
  });

  it('refreshes secondary Twitch pages for live and ended hosts, keeping freshness and expiry bounds', async () => {
    await seed('secondary-live-host', 'youtube', 'live', 'live', { pagePlatform: 'twitch' });
    await seed('secondary-ended-host', 'youtube', 'ended', 'live', { pagePlatform: 'twitch' });
    await seed('secondary-fresh', 'youtube', 'ended', 'live', { pagePlatform: 'twitch', age: 19 });
    await seed('secondary-expired', 'youtube', 'ended', 'live', { pagePlatform: 'twitch' });
    await seed('secondary-youtube-live', 'twitch', 'live', 'live', { pagePlatform: 'youtube' });
    await pg.exec("UPDATE external_stream SET expires_at = now() WHERE external_streamer_id = 'secondary-expired'");

    const ids = (await loadCandidates(db)).map((row) => row.externalStreamerId);
    expect(ids.sort()).toEqual(['secondary-ended-host', 'secondary-live-host', 'secondary-youtube-live']);
  });

  it('uses the latest actual page platform when an older Twitch page remains stale', async () => {
    await seed('latest-youtube', 'twitch', 'ended', 'live');
    await seed('latest-twitch', 'youtube', 'ended', 'live', { pagePlatform: 'twitch' });
    await pg.exec(`
      INSERT INTO external_stream SELECT external_streamer_id, 'live', NULL,
        now() - interval '21 minutes', expires_at, actual_start_at + interval '1 minute',
        created_at, 'youtube', detected_via_stream_id
      FROM external_stream WHERE external_streamer_id = 'latest-youtube';
      INSERT INTO external_stream SELECT external_streamer_id, 'live', NULL,
        now() - interval '21 minutes', expires_at, actual_start_at - interval '1 minute',
        created_at, 'youtube', detected_via_stream_id
      FROM external_stream WHERE external_streamer_id = 'latest-twitch';
    `);

    const ids = (await loadCandidates(db)).map((row) => row.externalStreamerId);
    expect(ids).toEqual(['latest-twitch']);
  });

  it('requires a current live host when a legacy secondary Twitch page has no recorded host', async () => {
    await seed('legacy-live-host', 'youtube', 'live', 'live', { pagePlatform: 'twitch', detectedHost: null });
    await seed('legacy-ended-host', 'youtube', 'ended', 'live', { pagePlatform: 'twitch', detectedHost: null });

    const ids = (await loadCandidates(db)).map((row) => row.externalStreamerId);
    expect(ids).toEqual(['legacy-live-host']);
  });

  it('rechecks stale YouTube live pages only for eligible live hosts', async () => {
    await seed('uruca-stale', 'youtube', 'live', 'live', { age: 600 });
    await seed('fresh', 'youtube', 'live', 'live', { age: 19 });
    await seed('boundary', 'youtube', 'live', 'live', { age: 20 });
    await seed('ended-host', 'youtube', 'ended', 'live');
    await seed('rejected', 'youtube', 'live', 'live');
    await seed('unknown-check', 'youtube', 'live', 'live');
    await pg.exec("UPDATE external_streamer SET review_status='rejected' WHERE id='rejected'; UPDATE external_stream SET last_polled_at=NULL WHERE external_streamer_id='unknown-check'");
    const rows = await loadCandidates(db);
    expect(rows.map(r => r.externalStreamerId)).toEqual(['unknown-check', 'uruca-stale', 'boundary']);
    expect(rows.every(r => r.refreshYoutubeLive)).toBe(true);
    await pg.exec("UPDATE stream SET is_hidden=true WHERE id='live'");
    expect(await loadCandidates(db)).toEqual([]);
    await pg.exec("UPDATE stream SET is_hidden=false WHERE id='live'");
    await pg.exec("UPDATE channel SET is_active=false");
    expect(await loadCandidates(db)).toEqual([]);
    await pg.exec("UPDATE channel SET is_active=true");
  });

  it('bounds result bytes by limiting unique candidates and prioritizes oldest checks', async () => {
    await pg.exec(`
      INSERT INTO external_streamer SELECT 'bulk-' || n, 'youtube', 'approved' FROM generate_series(1, 300) n;
      INSERT INTO stream_collaborator SELECT 'live', id FROM external_streamer WHERE id LIKE 'bulk-%';
      INSERT INTO stream_collaborator VALUES ('live', 'bulk-300');
      INSERT INTO external_stream SELECT 'bulk-' || n, 'live', NULL,
        now() - ((n + 20)::text || ' minutes')::interval, now() + interval '1 hour', now(), now(), 'twitch', 'ended'
      FROM generate_series(1, 300) n;
    `);
    const rows = await loadCandidates(db);
    expect(rows).toHaveLength(250);
    expect(new Set(rows.map((row) => row.externalStreamerId)).size).toBe(250);
    expect(rows[0]?.externalStreamerId).toBe('bulk-300');
    expect(rows[249]?.externalStreamerId).toBe('bulk-51');
  });
});
