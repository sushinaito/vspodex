-- Retroactive: verified already present in production on 2026-09-06.
-- A fresh replay lacked these six deny-all RLS flags and two stream_event
-- columns. Preserve the live security posture and remove local-only shims.
-- No new query, data backfill, index, policy or recurring work.
ALTER TABLE public.stream_collaborator ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stream_classification ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stream_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stream_event_stream ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_playlist ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_playlist_item ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.stream_event ADD COLUMN IF NOT EXISTS description jsonb;
ALTER TABLE public.stream_event ADD COLUMN IF NOT EXISTS banner_hidden boolean NOT NULL DEFAULT false;
