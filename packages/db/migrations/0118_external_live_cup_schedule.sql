-- Hand-apply before the worker release that opens the windows; the worker
-- tolerates its absence (a missing open_external_live_cup_windows makes the
-- YouTube pass skip the opener and carry on), and the web's `?reason=cup-start`
-- hint keeps 0117's answers until this file replaces its function. Nothing
-- here removes an object (the hosted apply route refuses removal-shaped DDL):
-- everything is CREATE TABLE IF NOT EXISTS, an idempotent INSERT or CREATE OR
-- REPLACE, and 0117's trigger stays exactly as it was created.
--
-- Schedule-anchored proactive discovery for CR Cup POVs (owner-approved
-- 2026-10-02). Production on Oct 2: うるか (TEAM 11, no VSPO member) went
-- live at 20:59:21 JST and was found at 21:12:09, because non-VSPO YouTube
-- POV discovery ran only on viewer demand, and 0117's window anchored to the
-- day's first CR-Cup-titled VSPO go-live (a solo practice stream at 18:21).
--  * external_live_cup_schedule: the owner-approved windows, one per JST day
--    and at most 45 minutes (CHECK): Oct 3 20:20–21:05 (scrim day 3 starts
--    at 21:00; start −40 min … +5 min) and Oct 4 16:20–17:05 (the final;
--    mainEventAt 17:00). apps/web/lib/campaigns/cr-cup-apex-11.ts carries
--    the same instants (discoveryWindows); a parity test keeps them equal.
--  * external_live_cup_account: the 25 non-VSPO players whose usual POV is
--    YouTube and whose channel has an approved binding (pov-live-identities).
--  * open_external_live_cup_windows(): the worker's YouTube pass calls it
--    every 30 s. Inside the window it grants the listed accounts with exactly
--    0117's invariants (event and viewer demand bounded to the window, the
--    day only moves forward, atomic with the fresh-live check, a leased row
--    keeps its deadline) and pulls them onto a 3-minute cadence; a day is
--    granted once, so every later call inside the window changes nothing.
--  * request_external_live_cup_start(): the web's hint now reads today's
--    schedule row instead of the CR-title helper, which stays in place unused.
--  * external_live_fast_cadence(): 3 minutes between checks (was 2); 0117's
--    trigger and its WHEN guard are unchanged.
-- Bound: windows of at most 45 minutes at a spacing of at least 3 minutes
-- give at most 15 proactive checks per listed account per scheduled day, at
-- up to 5 reservation units each (1 known-video validation + 4 discovery):
-- at most 75 per account and 1,875 per scheduled day for the 25 accounts, on
-- the event lane of the unchanged 5,000-unit live-refresh ledger. Checks stop
-- per account once it is found live.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';

CREATE TABLE IF NOT EXISTS public.external_live_cup_schedule (
  day date PRIMARY KEY,
  opens_at timestamptz NOT NULL,
  closes_at timestamptz NOT NULL,
  CONSTRAINT external_live_cup_schedule_length_check CHECK (closes_at>opens_at AND closes_at-opens_at<=interval '45 minutes'),
  CONSTRAINT external_live_cup_schedule_day_check CHECK (day=(opens_at AT TIME ZONE 'Asia/Tokyo')::date)
);
INSERT INTO public.external_live_cup_schedule(day,opens_at,closes_at) VALUES
  ('2026-10-03','2026-10-03 20:20:00+09:00','2026-10-03 21:05:00+09:00'),
  ('2026-10-04','2026-10-04 16:20:00+09:00','2026-10-04 17:05:00+09:00')
ON CONFLICT(day) DO UPDATE SET opens_at=EXCLUDED.opens_at,closes_at=EXCLUDED.closes_at;

CREATE TABLE IF NOT EXISTS public.external_live_cup_account (
  external_streamer_id uuid PRIMARY KEY REFERENCES public.external_streamer(id)
);
-- A fresh database has no imported accounts. Enroll only existing identities
-- from this event's allowlist. The production roster contains all 25.
INSERT INTO public.external_live_cup_account(external_streamer_id)
SELECT account.id
FROM public.external_streamer AS account
JOIN (VALUES
  ('8924b93d-9651-4f3d-bf2d-52766cdf2ab7'), -- cheeky (TEAM 01)
  ('c69ad016-7a32-4acd-b235-12d81ef72a13'), -- Ras (TEAM 02)
  ('636571df-2e82-4962-b26d-3bab12d1f7e3'), -- 葛葉 (TEAM 02)
  ('24cd8a11-a45b-4ca8-bb4c-5eb37eaed11b'), -- ハセシン (TEAM 03)
  ('9166e7be-201c-4c2c-a456-a60b290c5464'), -- ローレン・イロアス (TEAM 05)
  ('0a1319f0-7bed-4294-a4be-68ba098ccbc6'), -- Cpt (TEAM 05)
  ('7b8f3e08-7757-4029-ab07-5a45b210f149'), -- 麻倉シノ (TEAM 08)
  ('88e32658-5305-47ad-b256-a098eba1a160'), -- kinako (TEAM 09)
  ('b6834c2d-c616-40e6-9919-b7510bbdd7dd'), -- りんしゃんつかい (TEAM 09)
  ('40ea01df-21dd-4c84-85ca-2d7b7161ac73'), -- AlphaAzur (TEAM 10)
  ('b8881a26-50f1-4fc1-adaa-90187fe64d5b'), -- 叢雲カゲツ (TEAM 10)
  ('2a8e0cd4-16a8-4ce1-8079-045a7d68a125'), -- イブラヒム (TEAM 10)
  ('7268955d-a7c1-43d9-a7fb-340a18f10f95'), -- うるか (TEAM 11)
  ('fc1d7b0a-b7e6-4092-ab8d-34a6b10b234d'), -- Kamito (TEAM 12)
  ('69c40669-5d59-48fb-a60c-04de13dc6088'), -- 渋谷ハル (TEAM 12)
  ('e06dac70-7460-4f15-a137-9acef96144ab'), -- なっち (TEAM 15)
  ('83b5f566-ada8-4098-9f9b-3a34bd396f3d'), -- 小柳ロウ (TEAM 16)
  ('99be3417-c7d6-4bd2-bf34-68642ffa6fd5'), -- うぉっか (TEAM 16)
  ('0bf92ce0-e7a3-4d34-ba24-156fa85dbf85'), -- 不破湊 (TEAM 17)
  ('042d28ac-9bcc-4b23-a4ee-e0ad533109b9'), -- でっぴー (TEAM 17)
  ('928589ad-a7b4-4b4a-861c-c3580d344eef'), -- 1tappy (TEAM 18)
  ('50fc373c-888a-4d42-8fd5-155b1a5ec2e4'), -- 樋口楓 (TEAM 18)
  ('65df59f2-a1ea-4f3a-aebe-79383d0e1620'), -- Ru (TEAM 19)
  ('44868471-cf01-4169-965d-694464692906'), -- 4rmy (TEAM 20)
  ('249d11db-4b7c-4f86-a479-1d84dce5ec13')  -- ラトナ・プティ (TEAM 20)
) AS roster(id) ON roster.id::uuid = account.id
ON CONFLICT(external_streamer_id) DO NOTHING;

ALTER TABLE public.external_live_cup_schedule ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.external_live_cup_account ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.external_live_cup_schedule,public.external_live_cup_account FROM PUBLIC,anon,authenticated;

-- How many listed accounts were granted the window scheduled around `at`:
-- 0 outside every window, while the control is disabled, and once the day
-- has been granted. `at` exists for deterministic tests; the worker passes
-- the default. It never waits on a row: the worker calls it ahead of every
-- YouTube pass, so a listed row another transaction holds (a claim, a finish,
-- the web's hint) is skipped and granted on a later pass instead.
CREATE OR REPLACE FUNCTION public.open_external_live_cup_windows(at timestamptz DEFAULT now())
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
DECLARE s record; granted integer:=0;
BEGIN
  IF at IS NULL OR NOT EXISTS(SELECT 1 FROM external_live_control WHERE enabled) THEN RETURN 0; END IF;
  SELECT day,opens_at,closes_at INTO s FROM external_live_cup_schedule WHERE opens_at<=at AND at<closes_at ORDER BY opens_at LIMIT 1;
  IF NOT FOUND THEN RETURN 0; END IF;
  -- Only rows that do not exist yet: an existing row held by another
  -- transaction would otherwise make the conflict check wait for it.
  INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key)
  SELECT c.external_streamer_id,a.platform,a.account_key
  FROM external_live_cup_account c CROSS JOIN LATERAL external_live_accounts(c.external_streamer_id) a
  WHERE a.platform='youtube'
    AND NOT EXISTS(SELECT 1 FROM external_streamer_live_state q WHERE q.external_streamer_id=c.external_streamer_id AND q.platform='youtube')
  ON CONFLICT(external_streamer_id,platform) DO NOTHING;
  -- One grant per JST day with 0117's invariants, atomically with the
  -- fresh-live check: the rows are selected and locked with every grant
  -- predicate (SKIP LOCKED: a held row is simply not granted now), then
  -- updated in the same statement. Demand ends with the window (larger
  -- existing demand stays), the day only moves forward, a leased row
  -- receives the day and the demand but keeps its deadline.
  WITH due AS (
    SELECT q.external_streamer_id,q.platform
    FROM external_streamer_live_state q
    JOIN external_live_cup_account c ON c.external_streamer_id=q.external_streamer_id
    CROSS JOIN LATERAL external_live_accounts(c.external_streamer_id) a
    WHERE q.platform='youtube' AND a.platform='youtube' AND a.account_key=q.account_key
      AND (q.cup_window_day IS NULL OR q.cup_window_day<s.day)
      AND (q.state<>'live' OR q.checked_at IS NULL OR q.checked_at<=at-interval '20 minutes')
    FOR UPDATE OF q SKIP LOCKED
  )
  UPDATE external_streamer_live_state q SET
    cup_window_day=s.day,
    cup_window_until=s.closes_at,
    event_until=GREATEST(COALESCE(q.event_until,'-infinity'),s.closes_at),
    wanted_until=GREATEST(COALESCE(q.wanted_until,'-infinity'),s.closes_at),
    next_check_at=CASE WHEN q.lease_token IS NULL AND q.failures=0
        AND GREATEST(at,COALESCE(q.last_attempt_at,'-infinity')+interval '3 minutes')<s.closes_at
      THEN LEAST(q.next_check_at,GREATEST(at,COALESCE(q.last_attempt_at,'-infinity')+interval '3 minutes')) ELSE q.next_check_at END
  FROM due WHERE q.external_streamer_id=due.external_streamer_id AND q.platform=due.platform;
  GET DIAGNOSTICS granted=ROW_COUNT;
  RETURN granted;
END $fn$;
REVOKE ALL ON FUNCTION public.open_external_live_cup_windows(timestamptz) FROM PUBLIC,anon,authenticated;

-- The web's hint, now on the schedule: 'none' before today's window opens
-- (or with no row today) | 'opened' (granted now, or a replay of today's
-- open window) | 'live' (fresh live evidence, no day recorded) | 'ignored'
-- (not one of the listed accounts, no YouTube account, or the row belongs
-- to another account) | 'closed'
-- (after the window) | 'invalid' | 'disabled'. host_slugs and title_pattern
-- are validated as before but no longer decide anything.
CREATE OR REPLACE FUNCTION public.request_external_live_cup_start(person uuid,wanted_platform text,host_slugs text[],title_pattern text)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
DECLARE s record; today_jst date:=(now() AT TIME ZONE 'Asia/Tokyo')::date; granted record;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM external_live_control WHERE enabled) THEN RETURN 'disabled'; END IF;
  IF person IS NULL OR wanted_platform IS DISTINCT FROM 'youtube'
    OR host_slugs IS NULL OR cardinality(host_slugs) NOT BETWEEN 1 AND 16
    OR title_pattern IS NULL OR length(title_pattern) NOT BETWEEN 1 AND 256 THEN RETURN 'invalid'; END IF;
  SELECT day,opens_at,closes_at INTO s FROM external_live_cup_schedule WHERE day=today_jst;
  IF NOT FOUND OR now()<s.opens_at THEN RETURN 'none'; END IF;
  IF now()>=s.closes_at THEN RETURN 'closed'; END IF;
  -- Only the listed accounts can hold a window, so a hint for any other
  -- approved identity (e.g. a Twitch-default tile switched to YouTube) cannot
  -- widen the 25-account bound; it keeps the ordinary viewer floor.
  IF NOT EXISTS(SELECT 1 FROM external_live_cup_account c WHERE c.external_streamer_id=person) THEN RETURN 'ignored'; END IF;
  -- Already found live on fresh evidence: nothing left to discover.
  IF EXISTS(SELECT 1 FROM external_streamer_live_state q WHERE q.external_streamer_id=person AND q.platform='youtube'
    AND q.state='live' AND q.checked_at>now()-interval '20 minutes') THEN RETURN 'live'; END IF;
  INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key)
  SELECT person,a.platform,a.account_key FROM external_live_accounts(person) a WHERE a.platform='youtube'
  ON CONFLICT(external_streamer_id,platform) DO NOTHING;
  UPDATE external_streamer_live_state q SET
    cup_window_day=s.day,
    cup_window_until=s.closes_at,
    event_until=GREATEST(COALESCE(q.event_until,'-infinity'),s.closes_at),
    wanted_until=GREATEST(COALESCE(q.wanted_until,'-infinity'),s.closes_at),
    next_check_at=CASE WHEN q.lease_token IS NULL AND q.failures=0
        AND GREATEST(now(),COALESCE(q.last_attempt_at,'-infinity')+interval '3 minutes')<s.closes_at
      THEN LEAST(q.next_check_at,GREATEST(now(),COALESCE(q.last_attempt_at,'-infinity')+interval '3 minutes')) ELSE q.next_check_at END
  FROM external_live_accounts(person) a
  WHERE q.external_streamer_id=person AND q.platform='youtube' AND a.platform='youtube' AND a.account_key=q.account_key
    AND (q.cup_window_day IS NULL OR q.cup_window_day<s.day)
    AND (q.state<>'live' OR q.checked_at IS NULL OR q.checked_at<=now()-interval '20 minutes');
  IF FOUND THEN RETURN 'opened'; END IF;
  -- Nothing granted now: answer from what the row holds after any concurrent write.
  SELECT q.cup_window_day,q.cup_window_until,
    (q.state='live' AND q.checked_at>now()-interval '20 minutes') AS fresh_live INTO granted
  FROM external_streamer_live_state q JOIN external_live_accounts(person) a ON a.platform=q.platform AND a.account_key=q.account_key
  WHERE q.external_streamer_id=person AND q.platform='youtube';
  IF NOT FOUND THEN RETURN 'ignored'; END IF;
  IF granted.fresh_live THEN RETURN 'live'; END IF;
  IF granted.cup_window_day=s.day AND granted.cup_window_until>now() THEN RETURN 'opened'; END IF;
  RETURN 'closed';
END $fn$;
REVOKE ALL ON FUNCTION public.request_external_live_cup_start(uuid,text,text[],text) FROM PUBLIC,anon,authenticated;

-- 0117's cadence, three minutes apart: inside a granted window an unleased
-- row that is not known live comes back three minutes after its last attempt
-- when that deadline still falls before the window's end, and keeps the
-- window's demand (wanted_until) that an in-flight viewer claim's finish
-- would otherwise cut. The 0117 trigger that calls this is unchanged.
CREATE OR REPLACE FUNCTION public.external_live_fast_cadence()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
DECLARE candidate timestamptz:=GREATEST(now(),COALESCE(NEW.last_attempt_at,'-infinity')+interval '3 minutes');
BEGIN
  IF candidate<NEW.cup_window_until THEN
    NEW.next_check_at:=LEAST(NEW.next_check_at,candidate);
    NEW.wanted_until:=GREATEST(COALESCE(NEW.wanted_until,'-infinity'),NEW.cup_window_until);
  END IF;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.external_live_fast_cadence() FROM PUBLIC,anon,authenticated;

DO $roles$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['service_role','grok_second_pass','cursor_batch_reviewer','grok_bot_corrections','subtitle_runner'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON public.external_live_cup_schedule,public.external_live_cup_account FROM %I',r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.open_external_live_cup_windows(timestamptz) FROM %I',r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.request_external_live_cup_start(uuid,text,text[],text) FROM %I',r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.external_live_fast_cadence() FROM %I',r);
    END IF;
  END LOOP;
END $roles$;
COMMIT;
