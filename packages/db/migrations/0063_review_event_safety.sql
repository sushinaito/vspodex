-- A reviewer must create the parent and its verified memberships atomically.
-- SECURITY INVOKER: this grants no table/column permission or RLS bypass.
-- Apply by hand before installing the corresponding reviewer prompts.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.review_create_stream_event(event jsonb, members jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
SET lock_timeout = '1s'
AS $$
DECLARE
  member record;
  current_member public.stream_event_stream%ROWTYPE;
  new_event_id uuid;
  changed integer := 0;
  affected integer;
BEGIN
  IF jsonb_typeof(event) IS DISTINCT FROM 'object'
     OR jsonb_typeof(members) IS DISTINCT FROM 'array'
     OR octet_length(event::text) + octet_length(members::text) > 65536 THEN
    RAISE EXCEPTION 'Expected event object and members array, at most 64 KiB'
      USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(members) NOT BETWEEN 1 AND 64
     OR NOT event ?& ARRAY['id','slug','title','detection_method']
     OR event - ARRAY['id','slug','title','event_tag','detection_method','starts_at','ends_at'] <> '{}'::jsonb
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(members) m
       WHERE jsonb_typeof(m) IS DISTINCT FROM 'object'
         OR NOT m ?& ARRAY['stream_id','expected_event_id','expected_added_reason','expected_added_at']
         OR m - ARRAY['stream_id','expected_event_id','expected_added_reason','expected_added_at'] <> '{}'::jsonb
     ) THEN
    RAISE EXCEPTION 'Invalid event/member fields or member count (1..64)'
      USING ERRCODE = '22023';
  END IF;
  new_event_id := (event->>'id')::uuid;
  IF new_event_id IS NULL OR nullif(btrim(event->>'slug'), '') IS NULL
     OR nullif(btrim(event->>'title'), '') IS NULL THEN
    RAISE EXCEPTION 'Event id, slug and title are required' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(DISTINCT m.stream_id) FROM jsonb_to_recordset(members)
      AS m(stream_id uuid)) <> jsonb_array_length(members) THEN
    RAISE EXCEPTION 'Members must have distinct non-null stream IDs' USING ERRCODE = '22023';
  END IF;

  -- An absent membership has no row to lock. These transaction-only locks
  -- coordinate reviewers including all-orphan families. Workers need not use
  -- them: conditional DML/unique constraints below still catch their races.
  IF NOT pg_try_advisory_xact_lock(hashtextextended('review-event:' || (event->>'slug'), 0)) THEN
    RETURN jsonb_build_object('status','busy','changed',0);
  END IF;
  FOR member IN SELECT * FROM jsonb_to_recordset(members) AS m(
    stream_id uuid, expected_event_id uuid, expected_added_reason text,
    expected_added_at timestamptz) ORDER BY stream_id
  LOOP
    IF NOT pg_try_advisory_xact_lock(hashtextextended('review-member:' || member.stream_id::text, 0)) THEN
      RETURN jsonb_build_object('status','busy','changed',0);
    END IF;
    SELECT * INTO current_member FROM public.stream_event_stream
      WHERE stream_id = member.stream_id FOR UPDATE NOWAIT;
    IF current_member.event_id IS DISTINCT FROM member.expected_event_id
       OR current_member.added_reason IS DISTINCT FROM member.expected_added_reason
       OR current_member.added_at IS DISTINCT FROM member.expected_added_at THEN
      RETURN jsonb_build_object('status','stale','changed',0);
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.stream s JOIN public.channel c ON c.id = s.channel_id
      WHERE s.id = member.stream_id AND s.status IN ('live','scheduled')
        AND NOT s.is_hidden AND c.is_active AND c.review_status = 'approved'
    ) THEN
      RETURN jsonb_build_object('status','out_of_scope','changed',0);
    END IF;
  END LOOP;

  INSERT INTO public.stream_event (id,slug,title,event_tag,detection_method,starts_at,ends_at)
  VALUES (new_event_id,event->>'slug',event->>'title',event->>'event_tag',
    event->>'detection_method',(event->>'starts_at')::timestamptz,(event->>'ends_at')::timestamptz)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected = 0 THEN
    RETURN jsonb_build_object('status','conflict','changed',0);
  END IF;

  FOR member IN SELECT * FROM jsonb_to_recordset(members) AS m(
    stream_id uuid, expected_event_id uuid, expected_added_reason text,
    expected_added_at timestamptz) ORDER BY stream_id
  LOOP
    IF member.expected_event_id IS NULL THEN
      INSERT INTO public.stream_event_stream (stream_id,event_id,added_reason)
      VALUES (member.stream_id,new_event_id,'manual:grok-review')
      ON CONFLICT (stream_id) DO NOTHING;
    ELSE
      UPDATE public.stream_event_stream ses
      SET event_id = new_event_id,
          added_reason = 'manual:grok-review', added_at = now()
      WHERE ses.stream_id = member.stream_id
        AND ses.event_id = member.expected_event_id
        AND ses.added_reason IS NOT DISTINCT FROM member.expected_added_reason
        AND ses.added_at IS NOT DISTINCT FROM member.expected_added_at;
    END IF;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 1 THEN
      -- Also rolls back the parent and any earlier moves in this call. Never
      -- return success, keep an empty event, or retry using a new slug.
      RAISE EXCEPTION 'Event membership changed during review; roll back and defer'
        USING ERRCODE = '40001';
    END IF;
    changed := changed + affected;
  END LOOP;
  RETURN jsonb_build_object('status','applied','event_id',new_event_id,'changed',changed);
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object('status','busy','changed',0);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.review_create_stream_event(jsonb,jsonb)
  FROM PUBLIC, anon, authenticated;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='grok_second_pass') THEN
    GRANT EXECUTE ON FUNCTION public.review_create_stream_event(jsonb,jsonb) TO grok_second_pass;
  END IF;
END $$;

-- Safety net for already-running/older Cursor prompts that still INSERT the
-- parent directly. Only reviewer inserts enqueue this check, and they must
-- have an attachment by COMMIT. The worker's separate event-detection writes
-- are intentionally unaffected. WHEN is evaluated at INSERT, not at COMMIT.
CREATE OR REPLACE FUNCTION public.review_event_requires_member()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.stream_event_stream WHERE event_id = NEW.id) THEN
    RAISE EXCEPTION 'Reviewer event has no members; create event and attachments atomically'
      USING ERRCODE = '23514', CONSTRAINT = 'review_event_requires_member';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.review_event_requires_member() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS review_event_requires_member ON public.stream_event;
CREATE CONSTRAINT TRIGGER review_event_requires_member
AFTER INSERT ON public.stream_event
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (current_user = 'grok_second_pass')
EXECUTE FUNCTION public.review_event_requires_member();

COMMIT;
