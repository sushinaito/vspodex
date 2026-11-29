-- Apply manually before deploying the CR Cup prediction UI. No backfill.
-- Private server-only writer. A voter is a browser, not an account: the server
-- action mints a signed cookie id and passes it here with a keyed hash of the
-- caller's network. Nothing in these tables refers to a profile or an address.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '8s';

CREATE TABLE IF NOT EXISTS public.cr_cup_prediction_poll (
  scope text PRIMARY KEY CHECK (scope IN ('production', 'preview')),
  opens_at timestamptz NOT NULL,
  locks_at timestamptz NOT NULL CHECK (locks_at > opens_at),
  -- Lifetime admissions never decrease.
  admitted integer NOT NULL DEFAULT 0 CHECK (admitted >= 0 AND
    admitted <= CASE WHEN scope = 'production' THEN 2000 ELSE 100 END),
  -- New browsers one network may add per JST day. Tunable with an UPDATE.
  network_daily_cap smallint NOT NULL DEFAULT 10 CHECK (network_daily_cap BETWEEN 1 AND 1000)
);
INSERT INTO public.cr_cup_prediction_poll (scope, opens_at, locks_at)
VALUES ('production', '2026-09-29T10:00:00Z', '2026-10-04T08:00:00Z'),
       ('preview', '2026-09-29T10:00:00Z', '2026-10-04T08:00:00Z')
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS public.cr_cup_prediction_vote (
  scope text NOT NULL REFERENCES public.cr_cup_prediction_poll(scope),
  -- Server-minted browser id from the signed cookie.
  voter uuid NOT NULL,
  team smallint NOT NULL CHECK (team BETWEEN 1 AND 20),
  saves smallint NOT NULL DEFAULT 1 CHECK (saves BETWEEN 1 AND 10),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (scope, voter)
);
-- New browsers admitted from one network on one JST day. `network` is a keyed
-- hash of the address (an IPv6 address counts as its /64), never the address.
-- At most one row per admission, so it is bounded by the poll's capacity.
CREATE TABLE IF NOT EXISTS public.cr_cup_prediction_network (
  scope text NOT NULL REFERENCES public.cr_cup_prediction_poll(scope),
  network text NOT NULL CHECK (network ~ '^[A-Za-z0-9_-]{22,64}$'),
  day date NOT NULL,
  admitted smallint NOT NULL CHECK (admitted >= 1),
  PRIMARY KEY (scope, network, day)
);
ALTER TABLE public.cr_cup_prediction_poll ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cr_cup_prediction_vote ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cr_cup_prediction_network ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.cr_cup_prediction_poll, public.cr_cup_prediction_vote,
  public.cr_cup_prediction_network
FROM PUBLIC, anon, authenticated;

-- An earlier draft took an account id. It was never applied to the hosted
-- database; this only keeps a local replay from leaving two writers behind.
DROP FUNCTION IF EXISTS public.cast_cr_cup_prediction(text, uuid, integer);

CREATE OR REPLACE FUNCTION public.cast_cr_cup_prediction(
  p_scope text, p_voter uuid, p_team integer, p_network text
) RETURNS text LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public
SET lock_timeout = '500ms'
SET statement_timeout = '3s'
AS $$
DECLARE
  poll public.cr_cup_prediction_poll;
  previous public.cr_cup_prediction_vote;
  instant timestamptz;
  today date;
  from_network integer;
BEGIN
  IF p_scope IS NULL OR p_scope NOT IN ('production', 'preview') OR p_voter IS NULL
    OR p_team IS NULL OR p_team NOT BETWEEN 1 AND 20
    OR p_network IS NULL OR p_network !~ '^[A-Za-z0-9_-]{22,64}$' THEN RETURN 'invalid'; END IF;
  -- Serialize capacity checks AND updates across server instances. Re-read the
  -- wall clock after waiting: transaction-start now() could admit a late vote.
  SELECT * INTO poll FROM public.cr_cup_prediction_poll WHERE scope = p_scope FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unavailable'; END IF;
  instant := clock_timestamp();
  IF instant < poll.opens_at OR instant >= poll.locks_at THEN RETURN 'closed'; END IF;
  SELECT * INTO previous FROM public.cr_cup_prediction_vote
  WHERE scope = p_scope AND voter = p_voter;
  IF FOUND THEN
    -- Retries succeed without consuming a save or requiring a fresh totals scan.
    IF previous.team = p_team THEN RETURN 'unchanged'; END IF;
    IF previous.saves >= 10 THEN RETURN 'limit_reached'; END IF;
    IF instant < previous.updated_at + interval '30 seconds' THEN RETURN 'rate_limited'; END IF;
    UPDATE public.cr_cup_prediction_vote SET team = p_team, saves = saves + 1,
      updated_at = instant WHERE scope = p_scope AND voter = p_voter;
  ELSE
    IF poll.admitted >= (CASE WHEN p_scope = 'production' THEN 2000 ELSE 100 END)
      THEN RETURN 'full'; END IF;
    -- A cleared cookie is a new browser. The network's daily allowance is what
    -- bounds that; the poll row lock above makes this check race-free.
    today := (instant AT TIME ZONE 'Asia/Tokyo')::date;
    SELECT admitted INTO from_network FROM public.cr_cup_prediction_network
    WHERE scope = p_scope AND network = p_network AND day = today;
    IF from_network >= poll.network_daily_cap THEN RETURN 'network_limit'; END IF;
    INSERT INTO public.cr_cup_prediction_vote (scope, voter, team, updated_at)
      VALUES (p_scope, p_voter, p_team, instant);
    INSERT INTO public.cr_cup_prediction_network (scope, network, day, admitted)
      VALUES (p_scope, p_network, today, 1)
      ON CONFLICT (scope, network, day) DO UPDATE
      SET admitted = public.cr_cup_prediction_network.admitted + 1;
    UPDATE public.cr_cup_prediction_poll SET admitted = admitted + 1 WHERE scope = p_scope;
  END IF;
  RETURN 'ok';
END;
$$;
REVOKE ALL ON FUNCTION public.cast_cr_cup_prediction(text, uuid, integer, text)
FROM PUBLIC, anon, authenticated;
COMMIT;
