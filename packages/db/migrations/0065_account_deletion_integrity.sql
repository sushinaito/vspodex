-- Hand-apply before declaring the account-deletion workflow ready.
-- Supabase owns auth.users. Local/recovery bootstraps must provide its fixture.
-- NOT VALID preserves historical orphans; it DOES enforce future writes and
-- cascading deletes immediately. No historical row is changed or deleted here.
-- See docs/runbook-account-deletion.md before separately validating constraints.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.user_profile'::regclass
      AND conname = 'user_profile_supabase_user_id_users_id_fk') THEN
    ALTER TABLE public.user_profile
      ADD CONSTRAINT user_profile_supabase_user_id_users_id_fk
      FOREIGN KEY (supabase_user_id) REFERENCES auth.users(id)
      ON DELETE CASCADE NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.listening_event'::regclass
      AND conname = 'listening_event_user_id_user_profile_id_fk') THEN
    ALTER TABLE public.listening_event
      ADD CONSTRAINT listening_event_user_id_user_profile_id_fk
      FOREIGN KEY (user_id) REFERENCES public.user_profile(id)
      ON DELETE CASCADE NOT VALID;
  END IF;
END $$;
COMMIT;
