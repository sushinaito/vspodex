-- One private row serializes cached note-capacity reservations across web
-- instances. No historical user content is scanned, copied or modified.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';
CREATE TABLE IF NOT EXISTS public.note_storage_budget (
  id integer PRIMARY KEY CHECK (id = 1),
  measured_database_bytes bigint NOT NULL DEFAULT 0 CHECK (measured_database_bytes >= 0),
  measured_at timestamptz,
  reserved_bytes bigint NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0)
);
ALTER TABLE public.note_storage_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.note_storage_budget FROM PUBLIC, anon, authenticated;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grok_second_pass') THEN
    REVOKE ALL ON public.note_storage_budget FROM grok_second_pass;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'subtitle_runner') THEN
    REVOKE ALL ON public.note_storage_budget FROM subtitle_runner;
  END IF;
END $$;
INSERT INTO public.note_storage_budget (id) VALUES (1) ON CONFLICT DO NOTHING;
COMMIT;
