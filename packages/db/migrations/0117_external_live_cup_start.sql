-- Hand-apply in either order with the web release that sends `?reason=cup-start`
-- interest: while these functions are missing the web answers such interest on
-- the ordinary 20-minute viewer floor (undefined_function is tolerated and
-- re-probed every ten minutes), so the feature is simply off until applied.
-- No worker change, no backfill, no new table or grant: the 2-minute cadence
-- inside a window is a BEFORE UPDATE trigger on the state row the worker
-- already writes, bounded by cup_window_until (not `fast_until`: 0101's
-- request_external_live_event declares a plpgsql variable of that name).
--
-- CR Cup POV discovery speed-up (owner-approved 2026-10-01): one 30-minute
-- window per account per JST day, opened by that day's FIRST CR-Cup-titled
-- go-live of a named, approved, active roster host (computed from
-- stream/channel here, never taken from the caller). The grant is its own
-- bounded admission: event_until and wanted_until end with the window (never
-- the 1-hour event grant; larger existing demand is kept), a day granted once
-- is never re-opened, extended or replaced (cup_window_day only moves
-- forward), the grant is atomic with the fresh-live check, a leased row keeps
-- its deadline, and a replay changes nothing. Inside the window the row
-- returns on the 2-minute event cadence only while that deadline still falls
-- before the window's end, and the trigger restores the window's demand
-- (wanted_until) that an in-flight viewer claim's finish would otherwise cut;
-- checks stop once the account is found live. Reservation bound: 15 checks x
-- up to 5 units (1 known-video validation + 4 discovery) = 75 per mounted
-- account per JST day, inside the unchanged 5,000-unit live-refresh ledger.
--
-- Known limitation: the day's first start is read when a window is asked
-- for. A first start hidden or retitled BEFORE anyone asked lets a later
-- qualifying start open that day's single window; a window that crosses JST
-- midnight belongs to its start day.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';

ALTER TABLE public.external_streamer_live_state ADD COLUMN IF NOT EXISTS cup_window_until timestamptz;
ALTER TABLE public.external_streamer_live_state ADD COLUMN IF NOT EXISTS cup_window_day date;
-- An earlier draft of this file (development databases only) declared the
-- helper without the evaluation instant; both signatures must not coexist.
DROP FUNCTION IF EXISTS public.external_live_cup_start_until(text[],text);

-- When the named hosts' first CR-Cup-titled go-live of the JST day of `at`
-- ends its 30-minute window; NULL when none of them had started such a
-- stream by then. `at` exists for deterministic tests; callers pass now().
CREATE OR REPLACE FUNCTION public.external_live_cup_start_until(host_slugs text[],title_pattern text,at timestamptz DEFAULT now())
RETURNS timestamptz LANGUAGE sql STABLE SECURITY INVOKER
SET search_path=pg_catalog,public AS $fn$
  SELECT min(h.actual_start_at)+interval '30 minutes'
  FROM public.stream h JOIN public.channel c ON c.id=h.channel_id
  WHERE c.slug=ANY(host_slugs) AND c.is_active AND c.review_status='approved'
    AND NOT h.is_hidden AND h.status IN ('live','ended')
    AND h.actual_start_at>=(date_trunc('day',at AT TIME ZONE 'Asia/Tokyo') AT TIME ZONE 'Asia/Tokyo')
    AND h.actual_start_at<=at
    AND h.title ~* title_pattern
$fn$;
REVOKE ALL ON FUNCTION public.external_live_cup_start_until(text[],text,timestamptz) FROM PUBLIC,anon,authenticated;

-- 'opened' (granted now, or a replay of today's still-open window) | 'closed'
-- (today's window has passed, granted or not) | 'none' (no qualifying start
-- today) | 'live' (fresh live evidence: nothing to discover, no day recorded)
-- | 'ignored' (no YouTube account, or the row belongs to another account) |
-- 'invalid' | 'disabled'.
CREATE OR REPLACE FUNCTION public.request_external_live_cup_start(person uuid,wanted_platform text,host_slugs text[],title_pattern text)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
DECLARE window_until timestamptz; today_jst date:=(now() AT TIME ZONE 'Asia/Tokyo')::date; granted record;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM external_live_control WHERE enabled) THEN RETURN 'disabled'; END IF;
  IF person IS NULL OR wanted_platform IS DISTINCT FROM 'youtube'
    OR host_slugs IS NULL OR cardinality(host_slugs) NOT BETWEEN 1 AND 16
    OR title_pattern IS NULL OR length(title_pattern) NOT BETWEEN 1 AND 256 THEN RETURN 'invalid'; END IF;
  window_until:=public.external_live_cup_start_until(host_slugs,title_pattern,now());
  IF window_until IS NULL THEN RETURN 'none'; END IF;
  IF window_until>now() THEN
    -- Already found live on fresh evidence: nothing left to discover.
    IF EXISTS(SELECT 1 FROM external_streamer_live_state q WHERE q.external_streamer_id=person AND q.platform='youtube'
      AND q.state='live' AND q.checked_at>now()-interval '20 minutes') THEN RETURN 'live'; END IF;
    INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key)
    SELECT person,a.platform,a.account_key FROM external_live_accounts(person) a WHERE a.platform='youtube'
    ON CONFLICT(external_streamer_id,platform) DO NOTHING;
    -- One grant per JST day, atomically with the fresh-live check (a worker
    -- may commit live evidence between the pre-read above and this row lock):
    -- the window is its own bounded admission. Interest ends with the window;
    -- larger existing demand stays; the day only moves forward; a leased row
    -- receives the day and the demand but keeps its deadline.
    UPDATE external_streamer_live_state q SET
      cup_window_day=today_jst,
      cup_window_until=window_until,
      event_until=GREATEST(COALESCE(q.event_until,'-infinity'),window_until),
      wanted_until=GREATEST(COALESCE(q.wanted_until,'-infinity'),window_until),
      next_check_at=CASE WHEN q.lease_token IS NULL AND q.failures=0
          AND GREATEST(now(),COALESCE(q.last_attempt_at,'-infinity')+interval '2 minutes')<window_until
        THEN LEAST(q.next_check_at,GREATEST(now(),COALESCE(q.last_attempt_at,'-infinity')+interval '2 minutes')) ELSE q.next_check_at END
    FROM external_live_accounts(person) a
    WHERE q.external_streamer_id=person AND q.platform='youtube' AND a.platform='youtube' AND a.account_key=q.account_key
      AND (q.cup_window_day IS NULL OR q.cup_window_day<today_jst)
      AND (q.state<>'live' OR q.checked_at IS NULL OR q.checked_at<=now()-interval '20 minutes');
    IF FOUND THEN RETURN 'opened'; END IF;
  END IF;
  -- Nothing granted now: answer from what the row holds after any concurrent write.
  SELECT q.cup_window_day,q.cup_window_until,
    (q.state='live' AND q.checked_at>now()-interval '20 minutes') AS fresh_live INTO granted
  FROM external_streamer_live_state q JOIN external_live_accounts(person) a ON a.platform=q.platform AND a.account_key=q.account_key
  WHERE q.external_streamer_id=person AND q.platform='youtube';
  IF NOT FOUND THEN
    IF EXISTS(SELECT 1 FROM external_streamer_live_state q WHERE q.external_streamer_id=person AND q.platform='youtube')
      OR NOT EXISTS(SELECT 1 FROM external_live_accounts(person) a WHERE a.platform='youtube') THEN RETURN 'ignored'; END IF;
    RETURN 'closed';
  END IF;
  IF window_until>now() AND granted.fresh_live THEN RETURN 'live'; END IF;
  IF granted.cup_window_day=today_jst AND granted.cup_window_until>now() THEN RETURN 'opened'; END IF;
  RETURN 'closed';
END $fn$;
REVOKE ALL ON FUNCTION public.request_external_live_cup_start(uuid,text,text[],text) FROM PUBLIC,anon,authenticated;

-- Inside a granted window an unleased row that is not known live comes back
-- on the event cadence after every write (the worker's own finish included),
-- but only when that deadline still falls before the window's end: a check
-- that would land after it keeps the writer's own deadline. The same write
-- keeps the window's demand: a viewer claim that was in flight when the
-- window was granted finishes by cutting wanted_until to now, which would
-- leave the row ineligible for any claim. A lease, a failure backoff, fresh
-- live evidence or the window's end leave the row exactly as the writer set it.
CREATE OR REPLACE FUNCTION public.external_live_fast_cadence()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
DECLARE candidate timestamptz:=GREATEST(now(),COALESCE(NEW.last_attempt_at,'-infinity')+interval '2 minutes');
BEGIN
  IF candidate<NEW.cup_window_until THEN
    NEW.next_check_at:=LEAST(NEW.next_check_at,candidate);
    NEW.wanted_until:=GREATEST(COALESCE(NEW.wanted_until,'-infinity'),NEW.cup_window_until);
  END IF;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.external_live_fast_cadence() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS external_live_fast_cadence ON public.external_streamer_live_state;
CREATE TRIGGER external_live_fast_cadence BEFORE UPDATE ON public.external_streamer_live_state
  FOR EACH ROW WHEN (NEW.cup_window_until IS NOT NULL AND NEW.cup_window_until>now() AND NEW.lease_token IS NULL AND NEW.failures=0
    AND (NEW.state<>'live' OR NEW.checked_at IS NULL OR NEW.checked_at<=now()-interval '20 minutes'))
  EXECUTE FUNCTION public.external_live_fast_cadence();

DO $roles$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['service_role','grok_second_pass','cursor_batch_reviewer','grok_bot_corrections','subtitle_runner'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.request_external_live_cup_start(uuid,text,text[],text) FROM %I',r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.external_live_cup_start_until(text[],text,timestamptz) FROM %I',r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.external_live_fast_cadence() FROM %I',r);
    END IF;
  END LOOP;
END $roles$;
COMMIT;
