import { readFileSync } from 'node:fs';
import type postgres from 'postgres';

/** Only used against an explicit isolated localhost test database. */
export async function createYouTubeTestFixture(pg: postgres.Sql, ns: string, at: string) {
  if (!/^yt_[a-z0-9]+$/.test(ns)) throw new Error('Invalid test namespace');
  await pg.unsafe(`DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    CREATE SCHEMA ${ns}; CREATE TABLE ${ns}.test_clock(t timestamptz);
    INSERT INTO ${ns}.test_clock VALUES('${at}');
    CREATE FUNCTION ${ns}.test_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT t FROM ${ns}.test_clock';
    CREATE TABLE ${ns}.channel(id uuid PRIMARY KEY,is_active boolean,review_status text);
    CREATE TABLE ${ns}.channel_platform_link(channel_id uuid,platform text,platform_channel_id text,UNIQUE(channel_id,platform));
    CREATE TYPE ${ns}.stream_status AS ENUM('scheduled','live','ended');
    CREATE TABLE ${ns}.stream(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),channel_id uuid,platform text,platform_video_id text,
      title text NOT NULL DEFAULT '',description text,status ${ns}.stream_status,is_hidden boolean NOT NULL DEFAULT false,
      hidden_reason text,scheduled_start_at timestamptz,actual_start_at timestamptz,actual_end_at timestamptz,
      has_archive boolean DEFAULT true,thumbnail_url text,concurrent_viewers integer,is_members_only boolean DEFAULT false,
      topic_slug text,game_name_raw text,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),
      UNIQUE(platform,platform_video_id));
    CREATE TABLE ${ns}.stream_status_history(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),stream_id uuid,
      from_status ${ns}.stream_status,to_status ${ns}.stream_status,transitioned_at timestamptz DEFAULT now());
    CREATE TABLE ${ns}.stream_viewer_snapshot(stream_id uuid,sampled_at timestamptz DEFAULT now(),viewers integer,PRIMARY KEY(stream_id,sampled_at));
    CREATE TABLE ${ns}.notification_outbox(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),stream_id uuid,kind text,
      created_at timestamptz DEFAULT now(),settled_at timestamptz,outcome text,attempts integer DEFAULT 0,last_error text,UNIQUE(stream_id,kind));
    CREATE TABLE ${ns}.youtube_quota_usage(usage_date date,api_key_suffix text,units_used integer,calls_count integer,updated_at timestamptz,
      PRIMARY KEY(usage_date,api_key_suffix));
    CREATE TABLE ${ns}.reverse_collaborator_budget(id boolean PRIMARY KEY,usage_date date,lookups integer,searches integer,ordinary integer);
    CREATE TABLE ${ns}.youtube_comments_budget(id boolean PRIMARY KEY,usage_date date,units_reserved integer);
    CREATE TABLE ${ns}.watch_youtube_status_budget(id boolean PRIMARY KEY,usage_date date,units_reserved integer,updated_at timestamptz);
    CREATE TABLE ${ns}.external_refresh_viewer_budget(platform text PRIMARY KEY,usage_date date,units_reserved integer);
    CREATE TABLE ${ns}.youtube_live_refresh_budget(id boolean PRIMARY KEY,usage_date date,units_reserved integer,updated_at timestamptz);
    CREATE TABLE ${ns}.clip_video(id uuid,platform text,platform_video_id text,clip_channel_id uuid,status text);
    CREATE TABLE ${ns}.clip_channel(id uuid,platform text,review_status text);
    CREATE TABLE ${ns}.external_live_control(id boolean,enabled boolean,twitch_day date,twitch_requests integer);
    CREATE TABLE ${ns}.external_streamer(id uuid,platform text,platform_channel_id text,secondary_platform text,secondary_channel_id text,review_status text);
    CREATE TABLE ${ns}.external_stream(id uuid PRIMARY KEY,external_streamer_id uuid,platform text,platform_video_id text,status text,
      expires_at timestamptz,watch_status_checked_at timestamptz);
    CREATE TABLE ${ns}.stream_collaborator(stream_id uuid,external_streamer_id uuid,review_status text);`);
  const reserve = readFileSync(new URL('../migrations/0084_external_refresh_viewer_budget.sql',import.meta.url),'utf8')
    .match(/CREATE OR REPLACE FUNCTION public.reserve_external_refresh[\s\S]*?END \$fn\$;/)![0]
    .replaceAll('public.',`${ns}.`).replaceAll('pg_catalog,public',`pg_catalog,${ns}`)
    .replaceAll('now()',`${ns}.test_now()`);
  await pg.unsafe(reserve);
  // Test-only wall clock substitution; the shipped SQL has no caller-supplied clock.
  const migration = readFileSync(new URL('../migrations/0097_youtube_status_admission.sql',import.meta.url),'utf8')
    .replaceAll('public.',`${ns}.`).replaceAll('pg_catalog,public',`pg_catalog,${ns}`).replaceAll('public, pg_temp',`${ns}, pg_temp`)
    .replaceAll('clock_timestamp()',`${ns}.test_now()`);
  const connection = await pg.reserve();
  try {
    await connection.unsafe(migration);
    await connection.unsafe(readFileSync(new URL('../migrations/0098_snapshot_writer_locking.sql',import.meta.url),'utf8')
      .replaceAll('public.',`${ns}.`).replaceAll('pg_catalog,public',`pg_catalog,${ns}`));
    await connection.unsafe(readFileSync(new URL('../migrations/0103_youtube_comments_reserve.sql',import.meta.url),'utf8')
      .replaceAll('public.',`${ns}.`).replaceAll('pg_catalog,public',`pg_catalog,${ns}`)
      .replaceAll('clock_timestamp()',`${ns}.test_now()`));
    await connection.unsafe(readFileSync(new URL('../migrations/0105_stream_title_observation.sql',import.meta.url),'utf8')
      .replaceAll('public.',`${ns}.`));
    await connection.unsafe(readFileSync(new URL('../migrations/0107_youtube_status_withdrawn.sql',import.meta.url),'utf8')
      .replaceAll('public.',`${ns}.`).replaceAll('pg_catalog,public',`pg_catalog,${ns}`)
      .replaceAll('clock_timestamp()',`${ns}.test_now()`));
    await connection.unsafe(readFileSync(new URL('../migrations/0116_status_claim_rejected_mentions.sql',import.meta.url),'utf8')
      .replaceAll('public.',`${ns}.`).replaceAll('public, pg_temp',`${ns}, pg_temp`)
      .replaceAll('clock_timestamp()',`${ns}.test_now()`));
  } finally { connection.release(); }
}
