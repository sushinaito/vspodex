-- The unrelated @KamitoChannel account was incorrectly approved as Kamito.
-- Keep the real @-kamitochannel-2486 account; never restore the removed account.
-- Run the bounded, backed-up identity repair first. No generated UUIDs here.
-- Enforced for every DB writer, including old worker/reviewer deployments.
-- URL comparisons use the bounded helper below, shared by both slots.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '8s';
-- This is an account-denial predicate, not a general WHATWG URL parser.
-- Parse browser HTTP separator recovery and decode ASCII percent escapes once.
-- If an authority still needs Unicode/IDNA or non-ASCII percent decoding, fail
-- closed ONLY when its path contains the banned key. Ordinary unrelated ASCII
-- hosts, correct accounts, similar names and query/fragment mentions stay valid.
-- The 8 KiB URL limit bounds comparison work; channel URLs need no larger input.
CREATE OR REPLACE FUNCTION public.is_blocked_kamito_account_url(input_url text)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
AS $function$
DECLARE
  clean_url text;
  parts text[];
  authority text;
  account_path text;
BEGIN
  IF input_url IS NULL OR input_url = '' THEN RETURN false; END IF;
  IF octet_length(input_url) > 8192 THEN RETURN true; END IF;
  clean_url := translate(regexp_replace(input_url, '[[:cntrl:] ]', '', 'g'), chr(92), '/');
  -- Strip query/fragment before decoding so an encoded delimiter cannot turn
  -- a query-only mention into a path, nor truncate an actual account key.
  clean_url := regexp_replace(clean_url, '[?#].*$', '');
  IF position('%' IN clean_url) > 0 THEN
    SELECT string_agg(CASE WHEN token ~ '^%[0-9a-f]{2}$' THEN
        CASE WHEN get_byte(decode(substring(token FROM 2), 'hex'), 0) BETWEEN 1 AND 127
          THEN chr(get_byte(decode(substring(token FROM 2), 'hex'), 0)) ELSE token END
        ELSE token END, '' ORDER BY ordinal)
      INTO clean_url
      FROM regexp_matches(clean_url, '%[0-9a-fA-F]{2}|.', 'g') WITH ORDINALITY AS match(tokens, ordinal)
      CROSS JOIN LATERAL (SELECT lower(tokens[1]) AS token) AS decoded;
  ELSE
    clean_url := lower(clean_url);
  END IF;
  clean_url := lower(translate(regexp_replace(clean_url, '[[:cntrl:] ]', '', 'g'), chr(92), '/'));
  parts := regexp_match(clean_url, '^https?:/*([^/]*)(/.*)$');
  IF parts IS NULL THEN RETURN false; END IF;
  authority := regexp_replace(parts[1], ':[0-9]*$', '');
  account_path := parts[2];
  IF account_path !~ '/@?(kamitochannel|ucupdgqgfa4rw7mklvk7wwyg)(/|$)' THEN RETURN false; END IF;
  RETURN authority IN ('youtube.com', 'www.youtube.com', 'm.youtube.com')
    OR authority ~ '[^a-z0-9.:-]';
END
$function$;

ALTER TABLE public.external_streamer
  DROP CONSTRAINT IF EXISTS external_streamer_wrong_kamito_account_check;
ALTER TABLE public.external_streamer
  ADD CONSTRAINT external_streamer_wrong_kamito_account_check CHECK (
NOT (
  lower(coalesce(platform_channel_id, '')) = 'ucupdgqgfa4rw7mklvk7wwyg'
  OR lower(coalesce(secondary_channel_id, '')) = 'ucupdgqgfa4rw7mklvk7wwyg'
  OR (lower(coalesce(platform, 'youtube')) = 'youtube' AND (
    lower(ltrim(btrim(coalesce(platform_handle, '')), '@')) IN ('kamitochannel', 'ucupdgqgfa4rw7mklvk7wwyg')
    OR lower(ltrim(btrim(raw_name), '@')) IN ('kamitochannel', 'ucupdgqgfa4rw7mklvk7wwyg')
  ))
  OR (lower(coalesce(secondary_platform, 'youtube')) = 'youtube'
    AND lower(ltrim(btrim(coalesce(secondary_handle, '')), '@')) IN ('kamitochannel', 'ucupdgqgfa4rw7mklvk7wwyg'))
  OR public.is_blocked_kamito_account_url(channel_url)
  OR public.is_blocked_kamito_account_url(secondary_channel_url)
)
);
COMMIT;
