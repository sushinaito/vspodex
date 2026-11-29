-- Drop the danmaku-supporting chat ingestion tables. The danmaku overlay
-- itself is removed (overlaying elements on top of an embedded YouTube
-- player violates YouTube's Embedded Player API terms), and these tables
-- existed only to back that feature: chat_message stored polled live-chat
-- messages, chat_live_presence gated worker ingestion to streams with at
-- least one viewer, chat_cursor tracked per-stream pagination state.

DROP TABLE IF EXISTS public.chat_message CASCADE;
DROP TABLE IF EXISTS public.chat_live_presence CASCADE;
DROP TABLE IF EXISTS public.chat_cursor CASCADE;
