import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/pglite';
import type { SQL } from 'drizzle-orm';

const state = vi.hoisted(() => ({
  db: null as unknown,
  mode: 'normal',
  requests: [] as string[][],
  details: new Map<string, Record<string, unknown>>(),
  transactionDepth: 0,
}));
vi.mock('../db', () => ({ db: () => state.db }));
vi.mock('../quota', () => ({
  getQuotaSnapshot: async () => ({
    mode: state.mode,
    limit: 60_000,
    unitsUsed: state.mode === 'normal' ? 0 : 60_000,
    usageDate: '2026-09-12',
  }),
}));
vi.mock('../clip-language-model', () => ({
  predictClipLanguage: async () => [],
}));
vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@tsukimi/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tsukimi/platform')>()),
  youtubeAdapter: {
    fetchVideosByIds: async (
      ids: string[],
      options: { beforeRequest?: (units: number) => Promise<void> },
    ) => {
      expect(state.transactionDepth).toBe(0);
      await options.beforeRequest?.(1);
      state.requests.push(ids);
      return new Map(
        ids.flatMap((id) => (state.details.has(id) ? [[id, state.details.get(id)!]] : [])),
      );
    },
    fetchUploads: async (
      _: string,
      options: { beforeRequest?: (units: number) => Promise<void> },
    ) => {
      await options.beforeRequest?.(1);
      state.requests.push(['uploads']);
      return [];
    },
    fetchChannelProfiles: async (
      _: string[],
      options: { beforeRequest?: (units: number) => Promise<void> },
    ) => {
      await options.beforeRequest?.(1);
      state.requests.push(['profiles']);
      return new Map();
    },
  },
}));

import {
  ingestClipEntries,
  ingestClipChannel,
  backfillClipChannelProfiles,
  verifyCandidateChannel,
} from './ingest';
import { reattributeOrphanClips, resetClipAliasCache } from './talent';
import { resetClipQuotaAllowance } from './quota';
const { PGlite } = createRequire(
  new URL('../../../../../packages/db/package.json', import.meta.url),
)('@electric-sql/pglite');
const pg = new PGlite();
const rawDb = drizzle(pg);
state.db = new Proxy(rawDb, {
  get(target, property, receiver) {
    // postgres-js execute returns rows; PGlite's driver wraps them in QueryResult.
    if (property === 'execute') return async (query: SQL) => (await target.execute(query)).rows;
    if (property === 'transaction') return (callback: Parameters<typeof target.transaction>[0]) =>
      target.transaction(async (tx) => {
        state.transactionDepth += 1;
        try { return await callback(tx); }
        finally { state.transactionDepth -= 1; }
      });
    return Reflect.get(target, property, receiver);
  },
});
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const row = {
  id: id(1),
  platformChannelId: 'UCabcdefghijklmnopqrstuv',
  uploadsPlaylistId: 'UUabcdefghijklmnopqrstuv',
  language: null,
  languageSource: null,
};
const upload = {
  videoId: 'clip0000001',
  title: '切り抜き',
  description: '元配信 https://www.youtube.com/watch?v=source00123',
  thumbnailUrl: null,
  publishedAt: '2026-09-12T00:00:00Z',
};
function detail(over: Record<string, unknown> = {}) {
  return {
    ...upload,
    channelId: row.platformChannelId,
    channelTitle: 'clipper',
    durationSeconds: 45,
    aspectRatio: 9 / 16,
    defaultLanguage: 'ja',
    defaultAudioLanguage: 'ja',
    isLivestream: false,
    viewCount: null,
    ...over,
  };
}

beforeAll(async () => {
  await pg.exec(`
    CREATE TYPE platform AS ENUM ('youtube', 'twitch');
    CREATE TABLE channel (id uuid PRIMARY KEY, display_name text, aliases text[], slug text DEFAULT 'member', is_active boolean DEFAULT true, review_status text DEFAULT 'approved');
    CREATE TABLE channel_platform_link (channel_id uuid, platform text, platform_channel_id text, platform_handle text);
    CREATE TABLE stream (id uuid PRIMARY KEY, channel_id uuid, platform platform, platform_video_id text);
    CREATE TABLE stream_collaborator (stream_id uuid, matched_channel_id uuid, review_status text);
    CREATE TABLE clip_channel (id uuid PRIMARY KEY, platform_channel_id text, avatar_url text,
      license_verified_at timestamptz, language text, language_source text, language_confidence real,
      language_classifier_version text, last_upload_at timestamptz, updated_at timestamptz,
      last_polled_at timestamptz, uploads_playlist_id text);
    CREATE TABLE clip_video (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), clip_channel_id uuid NOT NULL,
      platform text NOT NULL DEFAULT 'youtube', platform_video_id text NOT NULL, title text NOT NULL,
      description text, thumbnail_url text, duration_seconds integer, is_short boolean DEFAULT false,
      published_at timestamptz, view_count bigint, view_count_updated_at timestamptz,
      language text, metadata_language text, audio_language text, detected_language text,
      detected_language_source text, language_confidence real, language_classifier_version text,
      source_stream_id uuid, source_platform_video_id text, source_channel_id uuid,
      license_number text, attribution_method text DEFAULT 'unresolved', source_start_seconds integer,
      source_end_seconds integer, span_method text, span_confidence real, status text DEFAULT 'visible',
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), UNIQUE (platform, platform_video_id));
    CREATE TABLE clip_video_talent (clip_video_id uuid REFERENCES clip_video(id), channel_id uuid,
      is_primary boolean NOT NULL DEFAULT false, published_at timestamptz, PRIMARY KEY (clip_video_id, channel_id));
    CREATE FUNCTION fail_clip_link() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected talent failure'; END $$;
  `);
  await pg.query("INSERT INTO clip_video (clip_channel_id, platform_video_id, title) VALUES ($1, 'pre-migration', 'Existing YouTube clip')", [id(1)]);
  const migration = readFileSync(new URL('../../../../../packages/db/migrations/0086_clip_source_platform.sql', import.meta.url), 'utf8');
  await pg.exec(migration);
  await pg.exec(migration); // Idempotent and compatible with an existing table.
  expect((await pg.query("SELECT source_platform FROM clip_video WHERE platform_video_id='pre-migration'")).rows)
    .toEqual([{ source_platform: 'youtube' }]);
});
beforeEach(async () => {
  state.mode = 'normal';
  state.requests = [];
  state.details.clear();
  resetClipAliasCache();
  resetClipQuotaAllowance();
  await pg.exec(
    'DROP TRIGGER IF EXISTS fail_link ON clip_video_talent; TRUNCATE clip_video_talent, clip_video, clip_channel, stream_collaborator, stream, channel;',
  );
  await pg.query(
    "INSERT INTO channel (id, display_name, aliases) VALUES ($1, 'host', '{}'), ($2, 'approved', '{}'), ($3, 'pending', '{}')",
    [id(2), id(3), id(4)],
  );
  await pg.query('INSERT INTO clip_channel (id, platform_channel_id) VALUES ($1, $2)', [
    row.id,
    row.platformChannelId,
  ]);
  await pg.query("INSERT INTO stream VALUES ($1, $2, 'youtube', 'source00123')", [id(5), id(2)]);
});
afterAll(async () => {
  await pg.close();
});

it('reuses fallback metadata through the actual clip/talent transaction without another API call', async () => {
  const result = await ingestClipEntries(row, [upload], {
    videoDetails: new Map([[upload.videoId, detail()]]),
  });
  expect(result.inserted).toBe(1);
  expect(state.requests).toEqual([]);
  const stored = await pg.query('SELECT duration_seconds, is_short FROM clip_video');
  expect(stored.rows[0]).toMatchObject({ duration_seconds: 45, is_short: true });
  expect((await pg.query('SELECT * FROM clip_video_talent')).rows).toHaveLength(1);
});

describe('real clip ingest + SQL persistence', () => {
  it('repairs duration/Shorts in the existing enrichment write after a degraded insert', async () => {
    await ingestClipEntries(row, [upload], { skipEnrichment: true });
    expect(
      (
        await pg.query(
          'SELECT duration_seconds, is_short, language_classifier_version FROM clip_video',
        )
      ).rows[0],
    ).toEqual({
      duration_seconds: null,
      is_short: false,
      language_classifier_version: null,
    });
    state.details.set(upload.videoId, detail());
    await ingestClipEntries(row, [upload]);
    const repaired = (
      await pg.query(
        'SELECT duration_seconds, is_short, language_classifier_version, language FROM clip_video',
      )
    ).rows[0];
    expect(repaired).toMatchObject({
      duration_seconds: 45,
      is_short: true,
      language: null,
    });
    expect(repaired.language_classifier_version).not.toBeNull();
    expect(state.requests).toEqual([[upload.videoId]]);
    await ingestClipEntries(row, [upload]);
    expect(state.requests).toHaveLength(1);
  });
  it.each(['stop', 'live-only'])(
    'ingests local RSS attribution at zero API cost in %s and defers missing sources',
    async (mode) => {
      state.mode = mode;
      expect((await ingestClipEntries(row, [upload])).inserted).toBe(1);
      const missing = {
        ...upload,
        videoId: 'clip0000002',
        description: 'https://youtu.be/missing0123',
      };
      const out = await ingestClipEntries(row, [missing]);
      expect(out.deferredVideoIds).toEqual([missing.videoId]);
      expect(out.skippedNotRoster).toBe(0);
      expect(state.requests).toEqual([]);
      await expect(ingestClipChannel(row)).rejects.toThrow('deferred');
      await expect(backfillClipChannelProfiles()).rejects.toThrow('deferred');
      await expect(verifyCandidateChannel(row.platformChannelId)).rejects.toThrow('deferred');
      expect(state.requests).toEqual([]);
    },
  );
  it('rolls clip insertion back when talent insertion fails and retries atomically', async () => {
    await pg.exec(
      'CREATE TRIGGER fail_link BEFORE INSERT ON clip_video_talent FOR EACH ROW EXECUTE FUNCTION fail_clip_link()',
    );
    await expect(ingestClipEntries(row, [upload], { skipEnrichment: true })).rejects.toThrow();
    expect((await pg.query('SELECT * FROM clip_video')).rows).toEqual([]);
    await pg.exec('DROP TRIGGER fail_link ON clip_video_talent');
    await ingestClipEntries(row, [upload], { skipEnrichment: true });
    await ingestClipEntries(row, [upload], { skipEnrichment: true });
    expect((await pg.query('SELECT * FROM clip_video')).rows).toHaveLength(1);
    expect((await pg.query('SELECT * FROM clip_video_talent')).rows).toHaveLength(1);
    expect(state.requests).toEqual([]);
  });
  it('repairs only locally joinable orphans past permanent misses, with approved talents and no HTTP', async () => {
    await pg.query(
      `INSERT INTO clip_video (clip_channel_id, platform_video_id, title, source_platform_video_id)
      SELECT $1, 'permanent-' || n, 'clip', 'absent-' || n FROM generate_series(1,501) n`,
      [row.id],
    );
    await pg.query(
      `INSERT INTO clip_video (clip_channel_id, platform_video_id, title, source_platform_video_id)
      VALUES ($1, 'repair-me', 'clip', 'source00123')`,
      [row.id],
    );
    await pg.query(
      "INSERT INTO stream_collaborator VALUES ($1, $2, 'approved'), ($1, $3, 'pending')",
      [id(5), id(3), id(4)],
    );
    state.mode = 'stop';
    expect(await reattributeOrphanClips(500)).toBe(1);
    expect(await reattributeOrphanClips(500)).toBe(0);
    const talents = (
      await pg.query('SELECT channel_id, is_primary FROM clip_video_talent ORDER BY channel_id')
    ).rows;
    expect(talents).toEqual([
      { channel_id: id(2), is_primary: true },
      { channel_id: id(3), is_primary: false },
    ]);
    expect(state.requests).toEqual([]);
  });
  it('concurrent ingestion commits one clip and unique approved talents, with HTTP outside transactions', async () => {
    await pg.query("INSERT INTO stream_collaborator VALUES ($1, $2, 'approved')", [id(5), id(3)]);
    state.details.set(upload.videoId, detail());
    await Promise.all([ingestClipEntries(row, [upload]), ingestClipEntries(row, [upload])]);
    expect((await pg.query('SELECT * FROM clip_video')).rows).toHaveLength(1);
    expect((await pg.query('SELECT channel_id FROM clip_video_talent ORDER BY channel_id')).rows)
      .toEqual([{ channel_id: id(2) }, { channel_id: id(3) }]);
  });
  it('rolls orphan source repair back if its talent insert fails', async () => {
    await pg.query(
      `INSERT INTO clip_video (clip_channel_id, platform_video_id, title, source_platform_video_id)
      VALUES ($1, 'repair-me', 'clip', 'source00123')`,
      [row.id],
    );
    await pg.exec(
      'CREATE TRIGGER fail_link BEFORE INSERT ON clip_video_talent FOR EACH ROW EXECUTE FUNCTION fail_clip_link()',
    );
    await expect(reattributeOrphanClips()).rejects.toThrow();
    expect(
      (await pg.query('SELECT source_stream_id FROM clip_video')).rows[0].source_stream_id,
    ).toBeNull();
  });
});

const twitchUpload = {
  ...upload, videoId: 'IqHTEPwoC-M', title: 'akarin纹身说还在发力【夢野あかり/VSPO中文】',
  description: 'ぶいすぽっ！許諾番号：12712\n原视频：\n最高ランクダイヤ CRカップやる気あります\nhttps://www.twitch.tv/videos/2870300563',
};

describe('Twitch-source ingestion and relinking', () => {
  it('stores the reported clip and correct host atomically, avoids a same-ID YouTube stream, and is idempotent', async () => {
    await pg.query("INSERT INTO stream VALUES ($1, $2, 'twitch', '2870300563'), ($3, $4, 'youtube', '2870300563')", [id(6), id(2), id(7), id(4)]);
    await pg.query("INSERT INTO stream_collaborator VALUES ($1, $2, 'approved'), ($1, $3, 'pending')", [id(6), id(3), id(4)]);
    state.details.set(twitchUpload.videoId, detail(twitchUpload));
    const first = await ingestClipEntries(row, [twitchUpload]);
    const second = await ingestClipEntries(row, [twitchUpload]);
    expect(first).toMatchObject({ inserted: 1, skippedNoSource: 0, skippedNotRoster: 0 });
    expect(second.inserted).toBe(0);
    expect((await pg.query('SELECT source_platform, source_platform_video_id, source_stream_id, source_channel_id, status FROM clip_video')).rows)
      .toEqual([{ source_platform: 'twitch', source_platform_video_id: '2870300563', source_stream_id: id(6), source_channel_id: id(2), status: 'visible' }]);
    expect((await pg.query('SELECT channel_id FROM clip_video_talent ORDER BY channel_id')).rows)
      .toEqual([{ channel_id: id(2) }, { channel_id: id(3) }]);
    expect(state.requests).toEqual([[twitchUpload.videoId]]); // Clip metadata once, never a Twitch source lookup.
  });
  it('keeps a roster-named Twitch orphan without external lookups, then repairs only its platform', async () => {
    await pg.query("UPDATE channel SET display_name='Akari', aliases=ARRAY['夢野あかり'] WHERE id=$1", [id(2)]);
    const out = await ingestClipEntries(row, [twitchUpload], { skipEnrichment: true });
    expect(out).toMatchObject({ inserted: 1, keptByTitle: 1 });
    await pg.query("INSERT INTO stream VALUES ($1, $2, 'youtube', '2870300563')", [id(7), id(4)]);
    expect(await reattributeOrphanClips()).toBe(0);
    await pg.query("INSERT INTO stream VALUES ($1, $2, 'twitch', '2870300563')", [id(6), id(2)]);
    expect(await reattributeOrphanClips()).toBe(1);
    expect(await reattributeOrphanClips()).toBe(0);
    expect((await pg.query('SELECT source_stream_id FROM clip_video')).rows[0])
      .toEqual({ source_stream_id: id(6) });
    expect(state.requests).toEqual([]);
  });
  it('retains roster rejection for unknown Twitch sources without requesting YouTube metadata for the source', async () => {
    const out = await ingestClipEntries(row, [{ ...twitchUpload, title: 'Unrelated guest' }], { skipEnrichment: true });
    expect(out).toMatchObject({ inserted: 0, skippedNoSource: 0, skippedNotRoster: 1 });
    expect(state.requests).toEqual([]);
  });
  it('defaults legacy writers to YouTube, so orphan repair does not cross into Twitch', async () => {
    await pg.query("INSERT INTO clip_video (clip_channel_id, platform_video_id, title, source_platform_video_id) VALUES ($1,'legacy-clip','clip','2870300563')", [row.id]);
    await pg.query("INSERT INTO stream VALUES ($1, $2, 'twitch', '2870300563')", [id(6), id(2)]);
    expect(await reattributeOrphanClips()).toBe(0);
    expect((await pg.query('SELECT source_platform FROM clip_video')).rows[0]).toEqual({ source_platform: 'youtube' });
  });
});
