-- Least-privilege database role for the "grok-second-pass" review automation.
--
-- The automation double-checks live/upcoming stream classifications and
-- collaborator chips and writes corrections directly. This role bounds what it
-- can touch so a bad run (or a poisoned prompt) cannot delete streams, hide
-- streams, or scribble tables it has no business in. Privileges are enforced by
-- explicit GRANTs; the role is BYPASSRLS (like a scoped backend role) so the
-- table grants below are the effective control rather than per-table policies.
--
-- Idempotent: safe to re-run. Re-running re-asserts the grant set.
--
-- Apply (direct/session connection, NOT the transaction pooler — role DDL wants
-- a real session):
--   psql "$SUPABASE_DIRECT_URL" -v grok_pw="$(openssl rand -hex 24)" \
--        -f scripts/db/roles/grok_second_pass_role.sql
-- Capture the password you pass in; build the automation's DATABASE_URL secret
-- from it (see docs/automations/grok-second-pass/README.md). Omit -v grok_pw to
-- manage the password out of band (the role is still (re)configured).

\set ON_ERROR_STOP on

-- 1. Role: login-capable, RLS-exempt, no other superuser-ish attributes.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grok_second_pass') THEN
    CREATE ROLE grok_second_pass WITH LOGIN BYPASSRLS;
  ELSE
    ALTER ROLE grok_second_pass WITH LOGIN BYPASSRLS;
  END IF;
END $$;

-- Set the password only when one was supplied via -v grok_pw=...
\if :{?grok_pw}
  ALTER ROLE grok_second_pass WITH PASSWORD :'grok_pw';
\endif

-- 2. Reset this role's object privileges so a re-run converges to exactly the
--    set below (does not touch role membership or the password).
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM grok_second_pass;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM grok_second_pass;
REVOKE ALL ON SCHEMA public FROM grok_second_pass;

-- 3. Read: the reviewer loads a lot of context (streams, channels, platform
--    links, classifications, collaborators, events, externals). Broad SELECT is
--    low-risk; writes are what we lock down.
GRANT USAGE ON SCHEMA public TO grok_second_pass;
GRANT USAGE ON SCHEMA extensions TO grok_second_pass;  -- pg_trgm operators used in reads
GRANT SELECT ON ALL TABLES IN SCHEMA public TO grok_second_pass;

-- ...except the webhook credential table. `private_grok_webhook` (created by
-- docs/automations/grok-second-pass/webhook-trigger.sql) holds the Cursor
-- endpoint URL + API key that this very role's runs are triggered with; the
-- blanket SELECT above would hand the reviewer its own trigger secret on every
-- re-run. The role is BYPASSRLS, so the table's RLS does not protect it here —
-- only an explicit revoke does. Guarded so this file still applies on a
-- database where the webhook kit has not been installed yet.
DO $$
BEGIN
  IF to_regclass('public.private_grok_webhook') IS NOT NULL THEN
    REVOKE ALL ON public.private_grok_webhook FROM grok_second_pass;
  END IF;
END $$;

-- ...and except personal data. The reviewer needs stream/channel/event context,
-- never who follows whom, private notes, watch progress or listening history.
-- The role is BYPASSRLS, so — as with the webhook table — only an explicit
-- revoke keeps these out of reach of a poisoned run, whose Discord note is an
-- exfiltration channel. (Security review 2026-09-02; applied on prod as the
-- `grok_role_no_personal_data` migration.)
REVOKE ALL ON
  user_profile,
  user_favorite,
  user_playlist,
  user_playlist_item,
  user_music_preference,
  user_clip_favorite,
  user_clip_block,
  user_clip_channel_block,
  user_role_assignment,
  stream_note,
  stream_watch_progress,
  listening_event,
  notification_outbox
FROM grok_second_pass;

-- subtitle_cue_feedback (migration 0054, PR #964) links a user id to the cues
-- they reported — per-account viewing activity, same class as the list above.
-- Guarded like the webhook table: the migration may not be present on every
-- database this file is applied to, but wherever it is, a re-run of the
-- blanket GRANT above must not hand the reviewer the table.
DO $$
BEGIN
  IF to_regclass('public.subtitle_cue_feedback') IS NOT NULL THEN
    REVOKE ALL ON public.subtitle_cue_feedback FROM grok_second_pass;
  END IF;
END $$;

-- user_feedback (migration 0058) is free-text a signed-in viewer wrote to
-- the operator — the same personal-data class as notes and cue reports.
DO $$
BEGIN
  IF to_regclass('public.user_feedback') IS NOT NULL THEN
    REVOKE ALL ON public.user_feedback FROM grok_second_pass;
  END IF;
END $$;

-- The note admission singleton is private operational state. A role-script
-- rerun must not undo migration 0067's explicit revocation after blanket reads.
DO $$
BEGIN
  IF to_regclass('public.note_storage_budget') IS NOT NULL THEN
    REVOKE ALL ON public.note_storage_budget FROM grok_second_pass;
  END IF;
  IF to_regclass('public.llm_request_budget') IS NOT NULL THEN
    REVOKE ALL ON public.llm_request_budget FROM grok_second_pass;
  END IF;
  IF to_regclass('public.youtube_live_refresh_budget') IS NOT NULL THEN
    REVOKE ALL ON public.youtube_live_refresh_budget FROM grok_second_pass;
  END IF;
END $$;

-- 4. Writes — narrowly scoped to the correction surface described in the
--    automation prompt. Anything not granted here is denied.

-- stream_classification: fix stream_type / game / topic slug and record the
-- signed manual_override in raw_json. Column-scoped so the role cannot rewrite
-- model/confidence/classified_at.
GRANT UPDATE (stream_type, game_canonical, resolved_topic_slug, raw_json)
  ON stream_classification TO grok_second_pass;

-- stream_collaborator: reject junk / fix "empty chips" by linking, and (since
-- 2026-08-31, owner decision) INSERT a linked row — preferably a sibling-POV
-- copy, and since 2026-09-01 also a first-row seed onto a known approved
-- identity when no sibling exists. The INSERT is
-- column-scoped: no id/created_at (defaults) and no match_score (the worker's
-- fuzzy-match internals — a seed must not fake one). "Known identity, never
-- invent a person" is a prompt rule the DB cannot express; inserted rows are signed
-- source='manual:grok-review' so the audit loop can tell them apart. Still no
-- DELETE (never delete collaborator rows).
GRANT UPDATE (review_status, matched_channel_id, external_streamer_id)
  ON stream_collaborator TO grok_second_pass;
GRANT INSERT (stream_id, raw_name, matched_channel_id, external_streamer_id,
              confidence, review_status, source)
  ON stream_collaborator TO grok_second_pass;

-- The signature itself is enforced here, not trusted to the prompt: a row the
-- reviewer inserts with source='llm' (or NULL) would pass the CHECK constraint
-- and be indistinguishable from a worker row to every provenance reader and to
-- the nightly auditor. This BEFORE INSERT trigger stamps source for inserts
-- made by the grok_second_pass session, whatever the statement said. Worker /
-- app inserts (other roles) are untouched — the WHEN clause keeps the plpgsql
-- call off their path entirely. The function and trigger are owned by whoever
-- applies this file (the project owner); grok_second_pass has no privilege to
-- DROP or ALTER either, and no UPDATE grant on `source`, so it cannot unsign a
-- row afterwards. review_status is deliberately left to the statement: the
-- README does not prescribe one for copies (the default 'pending' still
-- renders with the "?" hint).
CREATE OR REPLACE FUNCTION public.stream_collaborator_stamp_grok_source()
RETURNS trigger
LANGUAGE plpgsql
-- Pinned like every other function in the schema (0032/0049 convention).
-- The body resolves nothing through search_path — `current_user` is parser
-- syntax and `=` lives in pg_catalog — so this is posture, not a fix for a
-- reachable hole; it is what clears the Supabase advisor's
-- `function_search_path_mutable` WARN, the only function-level lint left.
SET search_path = public
AS $$
BEGIN
  -- Re-checked inside the function so it stays correct even if the trigger is
  -- ever re-created without the WHEN gate.
  IF current_user = 'grok_second_pass' THEN
    NEW.source := 'manual:grok-review';
  END IF;
  RETURN NEW;
END;
$$;

-- Functions grant EXECUTE to PUBLIC by default and anon/authenticated inherit
-- it; 0049's default-privilege revoke cannot strip that built-in grant (see
-- its header), so each function is revoked by name. Inert for a trigger
-- function — Postgres refuses to call it directly and PostgREST never exposes
-- one — but it keeps the schema's ACLs uniform with notify_grok_second_pass().
-- (Both applied on prod 2026-09-04 as `stamp_grok_source_fn_search_path_and_execute`.)
REVOKE EXECUTE ON FUNCTION public.stream_collaborator_stamp_grok_source()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_stream_collaborator_stamp_grok_source ON stream_collaborator;
CREATE TRIGGER trg_stream_collaborator_stamp_grok_source
BEFORE INSERT ON stream_collaborator
FOR EACH ROW
WHEN (current_user = 'grok_second_pass')
EXECUTE FUNCTION public.stream_collaborator_stamp_grok_source();

-- external_streamer: register a newly-identified external and set its
-- review_status (approve/reject retires chips everywhere at once).
GRANT INSERT, UPDATE ON external_streamer TO grok_second_pass;

-- external_stream: upsert a temp "live/upcoming" page (conflict key
-- platform+platform_video_id; the worker refreshes on the same key).
GRANT INSERT, UPDATE ON external_stream TO grok_second_pass;

-- stream_event: may mint per-team events (INSERT). Deliberately NO UPDATE, so
-- the role cannot touch stream_event.description / banner_hidden (owned by the
-- hourly stream-health routine) or any other event field, and NO DELETE.
-- The INSERT is column-scoped too: a table-wide INSERT would still let a new
-- event carry a description / banner_hidden, which is the hourly routine's
-- surface. Omitted columns are safe to omit: description is nullable and
-- banner_hidden defaults false.
GRANT INSERT (id, slug, title, event_tag, detection_method, starts_at, ends_at,
              created_at, updated_at)
  ON stream_event TO grok_second_pass;

-- stream_event_stream: attach (INSERT), move (UPDATE event_id), and the single
-- permitted deletion — detaching a stream that belongs on no event at all.
GRANT INSERT, UPDATE, DELETE ON stream_event_stream TO grok_second_pass;

-- 0063 adds the invoker-only atomic event writer and the deferred guard for
-- direct reviewer INSERTs. Apply that migration before installing new prompts;
-- a role-file re-run must also support a role first created after migrations.
DO $$ BEGIN
  IF to_regprocedure('public.review_create_stream_event(jsonb,jsonb)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.review_create_stream_event(jsonb,jsonb) TO grok_second_pass;
  END IF;
END $$;

-- 5. Deliberately withheld (documented so the intent is auditable):
--   * NO privilege on `stream` beyond SELECT  -> cannot hide (is_hidden) or
--     delete streams; those go through the separate approval path.
--   * NO DELETE on stream_classification / stream_collaborator / external_*.
--   * stream_collaborator INSERT is for linked identities only (prompt rule:
--     sibling copy, or first-row seed onto an already-known identity);
--     the column scope at least keeps match_score/created_at honest, and the
--     BEFORE INSERT trigger above pins source='manual:grok-review' at the DB.
--   * NO UPDATE on stream_event, and INSERT excludes description/banner_hidden
--     -> the banner surface is untouched on both new and existing events.
--   * NO write on channel / channel_platform_link / user_* / anything else.
--   * NO privilege at all on the personal-data tables (user_*, stream_note,
--     stream_watch_progress, listening_event, notification_outbox) — revoked
--     explicitly after the blanket SELECT, see step 3.
--   * NO privilege at all on private_grok_webhook (the reviewer's own trigger
--     secret) — revoked explicitly after the blanket SELECT, see step 3.
--
-- New tables added later are NOT auto-granted (no ALTER DEFAULT PRIVILEGES on
-- purpose); re-run this file after a migration if the reviewer needs a new one.
-- Re-running is safe for the webhook table too: the revoke above re-applies
-- right after the blanket SELECT grant, so a re-run never leaves it exposed.
