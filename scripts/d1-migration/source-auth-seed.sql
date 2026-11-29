-- Bounded operator query, executed within the SAME open repeatable-read,
-- read-only PostgreSQL transaction as the application export (copy-run export).
-- Never execute as a visitor. It reads auth.users and public.user_profile only:
-- there is no Auth deletion outbox (owner decision 2026-10-01), so the manifest's
-- retained deletion events are always empty.
-- Parameters: $1 source UUID (operator pin), $2 namespace, $3 fresh generation UUID,
-- $4 application snapshot ID, $5 catalog hash, $6 previous target generation or NULL.
-- Confirmed, live Auth user: the predicate below must stay identical to
-- CONFIRMED_AUTH_USER in transfer.mjs, which filters the exported account rows.
WITH identities AS MATERIALIZED (
 SELECT u.id FROM auth.users u WHERE u.deleted_at IS NULL AND (u.email_confirmed_at IS NOT NULL OR u.phone_confirmed_at IS NOT NULL) ORDER BY u.id LIMIT 1001
), orphans AS MATERIALIZED (
 -- Historical orphans: profiles whose Auth user no longer exists (treated as deleted).
 SELECT p.supabase_user_id AS auth_id,p.id AS profile_id FROM public.user_profile p
 WHERE NOT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=p.supabase_user_id) ORDER BY p.supabase_user_id LIMIT 1001
), unconfirmed AS (
 -- Profiles whose Auth user exists but is unconfirmed or soft-deleted: not the decided
 -- case, so the caller refuses the export rather than tombstoning a live user.
 SELECT count(*)::integer AS n FROM public.user_profile p JOIN auth.users u ON u.id=p.supabase_user_id
 WHERE NOT (u.deleted_at IS NULL AND (u.email_confirmed_at IS NOT NULL OR u.phone_confirmed_at IS NOT NULL))
), envelope AS (
 SELECT jsonb_build_object('sourceId',$1::uuid,'namespace',$2::text,'generation',$3::uuid,
 'snapshotId',$4::text,'catalogHash',$5::text,'previousGeneration',$6::uuid,
 'identities',(SELECT coalesce(jsonb_agg(id ORDER BY id),'[]'::jsonb) FROM identities),
 'events','[]'::jsonb) AS manifest,
 (SELECT coalesce(jsonb_agg(jsonb_build_object('authId',auth_id,'profileId',profile_id) ORDER BY auth_id),'[]'::jsonb) FROM orphans) AS orphans,
 (SELECT n FROM unconfirmed) AS unconfirmed_profiles
 WHERE current_setting('transaction_isolation')='repeatable read' AND current_setting('transaction_read_only')='on'
 AND (SELECT count(*) FROM identities)<=1000 AND (SELECT count(*) FROM orphans)<=1000
)
SELECT manifest,orphans,unconfirmed_profiles FROM envelope WHERE octet_length(manifest::text)+octet_length(orphans::text)<=262144;
-- Exactly one row required; zero rows means refused (outside a read-only
-- repeatable-read snapshot, beyond the 1,000-identity/1,000-orphan bounds, or over
-- 256 KiB for the manifest and orphan list together).
-- unconfirmed_profiles must be 0. Remove previousGeneration only when its value
-- is null before passing to seed(). Keep the snapshot transaction open for ALL
-- application exports; this query's success alone is not an import receipt.
