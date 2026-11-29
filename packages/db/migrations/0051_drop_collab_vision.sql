-- Retire collab-vision (silent-collab detection via live-frame screenshots).
--
-- The `tsubaki-collab-vision` Cloudflare Worker (formerly apps/collab-vision)
-- had been failing every 30-min cron with HTTP 401 since its first deploy on
-- 2026-07-25, and the Cursor/Grok second-pass automation
-- (docs/automations/grok-second-pass) now covers the silent-collab case. All
-- three tables held 0 rows at removal time and nothing else references them
-- (no views, no foreign keys). Reverses 0031_collab_vision.sql and the
-- collab_vision_candidates() hardening in 0032.
--
-- Apply by hand on a direct connection, like every migration here (see
-- docs/runbook-migrations.md).
DROP FUNCTION IF EXISTS public.collab_vision_candidates();
DROP TABLE IF EXISTS public.collab_vision_suggestion;
DROP TABLE IF EXISTS public.collab_vision_check;
DROP TABLE IF EXISTS public.collab_vision_budget;
