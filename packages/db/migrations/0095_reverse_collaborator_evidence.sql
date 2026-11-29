-- One reusable row; counters survive worker restarts and migration replay.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';
CREATE TABLE IF NOT EXISTS public.reverse_collaborator_budget (
  id boolean PRIMARY KEY DEFAULT true CHECK(id),
  usage_date date NOT NULL,
  lookups integer NOT NULL DEFAULT 0 CHECK(lookups BETWEEN 0 AND 20),
  searches integer NOT NULL DEFAULT 0 CHECK(searches BETWEEN 0 AND 20),
  ordinary integer NOT NULL DEFAULT 0 CHECK(ordinary BETWEEN 0 AND 60)
);
ALTER TABLE public.reverse_collaborator_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reverse_collaborator_budget FROM PUBLIC,anon,authenticated;
INSERT INTO public.reverse_collaborator_budget(id,usage_date)
VALUES(true,(now() AT TIME ZONE 'America/Los_Angeles')::date) ON CONFLICT(id) DO NOTHING;

-- Pure bounded text helpers keep SQL candidate admission compatible with the
-- service matcher without transferring whole external descriptions.
CREATE OR REPLACE FUNCTION public.reverse_collaborator_mentions(p_text text,p_aliases text[],
  p_left_clipped boolean DEFAULT false,p_right_clipped boolean DEFAULT false)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog,public
AS $$
  WITH value AS (SELECT lower(normalize(left(coalesce(p_text,''),5000),NFKC)) AS text),
  aliases AS (SELECT regexp_replace(lower(normalize(a,NFKC)),
    U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+','','g') AS needle
    FROM unnest(p_aliases[1:8]) a WHERE length(a) BETWEEN 2 AND 40)
  SELECT EXISTS(SELECT 1 FROM value,aliases WHERE length(needle)>=2 AND CASE
    WHEN needle ~ '^[a-z0-9_]+$' THEN text ~ (CASE WHEN p_left_clipped THEN '[^a-z0-9_]' ELSE '(^|[^a-z0-9_])' END
      ||needle||CASE WHEN p_right_clipped OR length(left(p_text,5001))>5000 THEN '[^a-z0-9_]' ELSE '($|[^a-z0-9_])' END)
    ELSE strpos(regexp_replace(text,
      U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+','','g'),needle)>0 END);
$$;
CREATE OR REPLACE FUNCTION public.reverse_collaborator_excerpt(p_text text,p_aliases text[])
RETURNS jsonb LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog,public
AS $$
  -- Overlapping original-text windows preserve compatibility forms and spaces.
  -- At most 27 windows of 384 characters; unusually wide spans are inconclusive.
  -- A clipped edge cannot establish an ASCII token boundary. Skip that window
  -- so the next overlap retains the missing neighbor; real source edges count.
  WITH value AS (SELECT left(coalesce(p_text,''),5000) AS text,
    length(left(coalesce(p_text,''),5001)) AS source_length), windows AS (
    SELECT n,substring(text FROM n FOR 384) AS text,n>1 AS left_clipped,
      least(n+383,length(text))<source_length AS right_clipped
    FROM value CROSS JOIN LATERAL generate_series(1,length(text),192) n
  ) SELECT coalesce((SELECT jsonb_build_object('description',text,
      'descriptionEdges',jsonb_build_object('leftClipped',left_clipped,'rightClipped',right_clipped))
    FROM windows WHERE public.reverse_collaborator_mentions(text,p_aliases,left_clipped,right_clipped)
    ORDER BY n LIMIT 1),jsonb_build_object('description','',
      'descriptionEdges',jsonb_build_object('leftClipped',false,'rightClipped',coalesce(p_text,'')<>'')));
$$;
REVOKE ALL ON FUNCTION public.reverse_collaborator_mentions(text,text[],boolean,boolean),
  public.reverse_collaborator_excerpt(text,text[]) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.reserve_reverse_collaborator(p_kind text,p_key text,p_limit integer)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public
SET lock_timeout='500ms' SET statement_timeout='3s'
AS $$
DECLARE d date := (now() AT TIME ZONE 'America/Los_Angeles')::date;
  b public.reverse_collaborator_budget; used bigint;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('lookup','search','ordinary') OR p_limit IS NULL
    OR p_limit<=0 OR p_limit>60000 THEN RETURN false; END IF;
  IF p_kind<>'lookup' AND (p_key IS NULL OR length(p_key)<>6) THEN RETURN false; END IF;
  SELECT * INTO b FROM public.reverse_collaborator_budget WHERE id FOR UPDATE;
  IF NOT FOUND OR b.usage_date>d THEN RETURN false; END IF;
  IF b.usage_date<d THEN b.lookups:=0; b.searches:=0; b.ordinary:=0; END IF;
  IF (p_kind='lookup' AND b.lookups>=20) OR (p_kind='search' AND b.searches>=20)
    OR (p_kind='ordinary' AND b.ordinary>=60) THEN RETURN false; END IF;
  IF p_kind<>'lookup' THEN
    -- Only the daemon backend can reach this branch: the reviewer receives no
    -- quota-ledger grants. Shared ordinary usage must be known and below 75%.
    SELECT sum(units_used) INTO used FROM public.youtube_quota_usage WHERE usage_date=d;
    IF used IS NULL OR used+1>=p_limit*0.75 THEN RETURN false; END IF;
    IF p_kind='ordinary' THEN
      LOCK TABLE public.youtube_quota_usage IN SHARE ROW EXCLUSIVE MODE;
      SELECT sum(units_used) INTO used FROM public.youtube_quota_usage WHERE usage_date=d;
      IF used IS NULL OR used+1>=p_limit*0.75 THEN RETURN false; END IF;
      INSERT INTO public.youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)
        VALUES(d,p_key,1,1) ON CONFLICT(usage_date,api_key_suffix) DO UPDATE SET
          units_used=youtube_quota_usage.units_used+1,calls_count=youtube_quota_usage.calls_count+1,updated_at=now();
    END IF;
  END IF;
  UPDATE public.reverse_collaborator_budget SET usage_date=d,
    lookups=b.lookups+CASE WHEN p_kind='lookup' THEN 1 ELSE 0 END,
    searches=b.searches+CASE WHEN p_kind='search' THEN 1 ELSE 0 END,
    ordinary=b.ordinary+CASE WHEN p_kind='ordinary' THEN 1 ELSE 0 END WHERE id;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.reserve_reverse_collaborator(text,text,integer) FROM PUBLIC,anon,authenticated;
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='grok_bot_corrections') THEN
    GRANT SELECT,UPDATE ON public.reverse_collaborator_budget TO grok_bot_corrections;
    GRANT EXECUTE ON FUNCTION public.reserve_reverse_collaborator(text,text,integer) TO grok_bot_corrections;
    GRANT EXECUTE ON FUNCTION public.reverse_collaborator_mentions(text,text[],boolean,boolean),
      public.reverse_collaborator_excerpt(text,text[]) TO grok_bot_corrections;
    -- Public metadata only, required by the cache evidence reader. No new
    -- editorial, identity, quota-ledger or external-stream lifecycle writes.
    GRANT SELECT(title,description,scheduled_start_at) ON public.external_stream TO grok_bot_corrections;
  END IF;
END $$;
COMMIT;
