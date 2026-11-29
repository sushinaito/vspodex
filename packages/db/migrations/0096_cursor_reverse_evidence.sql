-- Apply after 0095. Existing Cursor metadata reads and editorial guards remain.
BEGIN;
CREATE OR REPLACE FUNCTION public.reserve_cursor_reverse_evidence(
  p_stream uuid, p_batch uuid DEFAULT NULL, p_owner uuid DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public SET lock_timeout='500ms' SET statement_timeout='3s'
AS $$
DECLARE ids uuid[];
BEGIN
  -- Direct, dedicated LOGIN roles only; SET ROLE from a broader connection is
  -- deliberately insufficient. No arbitrary budget kind/key or counter reset.
  IF session_user NOT IN ('cursor_batch_reviewer','grok_second_pass') THEN
    RAISE EXCEPTION 'Unsupported Cursor connection' USING ERRCODE='42501';
  END IF;
  IF session_user='cursor_batch_reviewer' THEN
    PERFORM set_config('tsukimi.cursor_batch_id',coalesce(p_batch::text,''),true);
    PERFORM set_config('tsukimi.cursor_owner_id',coalesce(p_owner::text,''),true);
    ids:=cursor_review.assert_owner();
    IF NOT coalesce(p_stream=ANY(ids),false) THEN
      RAISE EXCEPTION 'Reverse evidence outside Cursor batch' USING ERRCODE='42501';
    END IF;
  ELSIF p_batch IS NOT NULL OR p_owner IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected batch credentials' USING ERRCODE='42501';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.stream s JOIN public.channel c ON c.id=s.channel_id
    WHERE s.id=p_stream AND NOT s.is_hidden AND c.is_active AND c.review_status='approved'
      AND s.status IN ('live','scheduled','ended')
      AND coalesce(s.actual_start_at,s.scheduled_start_at) BETWEEN now()-interval '24 hours' AND now()+interval '24 hours')
    THEN RETURN 'out_of_scope'; END IF;
  IF public.reserve_reverse_collaborator('lookup','',60000) THEN RETURN 'admitted'; END IF;
  RETURN 'lookup_budget_denied';
END $$;
REVOKE ALL ON FUNCTION public.reserve_cursor_reverse_evidence(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_cursor_reverse_evidence(uuid,uuid,uuid),
  public.reverse_collaborator_mentions(text,text[],boolean,boolean),
  public.reverse_collaborator_excerpt(text,text[]) TO cursor_batch_reviewer,grok_second_pass;
COMMENT ON FUNCTION public.reserve_cursor_reverse_evidence(uuid,uuid,uuid) IS
  'Fixed cached-lookup reservation; shares 0095 global 20/Pacific-day cap. No provider or editorial writes.';
COMMIT;
