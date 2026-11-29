CREATE TYPE "public"."platform" AS ENUM('youtube', 'twitch');--> statement-breakpoint
CREATE TYPE "public"."review_status" AS ENUM('pending', 'approved', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."stream_status" AS ENUM('scheduled', 'live', 'ended');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('admin', 'moderator');--> statement-breakpoint
CREATE TABLE "channel" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"description" text,
	"country" text,
	"primary_platform" "platform" NOT NULL,
	"avatar_url" text,
	"banner_url" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"review_status" "review_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "channel_platform_link" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_id" uuid NOT NULL,
	"platform" "platform" NOT NULL,
	"platform_channel_id" text NOT NULL,
	"platform_handle" text,
	"discovered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_polled_at" timestamp with time zone,
	"poll_interval_seconds" integer DEFAULT 300 NOT NULL,
	"websub_expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "chat_cursor" (
	"stream_id" uuid PRIMARY KEY NOT NULL,
	"live_chat_id" text,
	"page_token" text,
	"last_polled_at" timestamp with time zone,
	"next_poll_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "chat_live_presence" (
	"stream_id" uuid PRIMARY KEY NOT NULL,
	"last_viewer_ping_at" timestamp with time zone DEFAULT now() NOT NULL,
	"viewer_count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_message" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"stream_id" uuid NOT NULL,
	"source_message_id" text NOT NULL,
	"author_channel_id" text,
	"author_display_name" text NOT NULL,
	"author_is_member" boolean DEFAULT false NOT NULL,
	"author_is_moderator" boolean DEFAULT false NOT NULL,
	"author_color" text,
	"message_text" text NOT NULL,
	"posted_at" timestamp with time zone NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stream" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_id" uuid NOT NULL,
	"platform" "platform" NOT NULL,
	"platform_video_id" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"status" "stream_status" NOT NULL,
	"scheduled_start_at" timestamp with time zone,
	"actual_start_at" timestamp with time zone,
	"actual_end_at" timestamp with time zone,
	"thumbnail_url" text,
	"concurrent_viewers" integer,
	"is_hidden" boolean DEFAULT false NOT NULL,
	"is_members_only" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stream_status_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"stream_id" uuid NOT NULL,
	"from_status" "stream_status",
	"to_status" "stream_status" NOT NULL,
	"transitioned_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_favorite" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"display_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_profile" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"supabase_user_id" uuid NOT NULL,
	"username" text NOT NULL,
	"display_name" text NOT NULL,
	"avatar_url" text,
	"status_message" text,
	"bio" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_profile_supabase_user_id_unique" UNIQUE("supabase_user_id"),
	CONSTRAINT "user_profile_username_unique" UNIQUE("username")
);
--> statement-breakpoint
CREATE TABLE "user_role_assignment" (
	"user_id" uuid NOT NULL,
	"role" "user_role" NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_role_assignment_user_id_role_pk" PRIMARY KEY("user_id","role")
);
--> statement-breakpoint
CREATE TABLE "websub_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"platform" "platform" NOT NULL,
	"platform_channel_id" text NOT NULL,
	"platform_video_id" text NOT NULL,
	"published_at" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "channel_platform_link" ADD CONSTRAINT "channel_platform_link_channel_id_channel_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channel"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_cursor" ADD CONSTRAINT "chat_cursor_stream_id_stream_id_fk" FOREIGN KEY ("stream_id") REFERENCES "public"."stream"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_live_presence" ADD CONSTRAINT "chat_live_presence_stream_id_stream_id_fk" FOREIGN KEY ("stream_id") REFERENCES "public"."stream"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_message" ADD CONSTRAINT "chat_message_stream_id_stream_id_fk" FOREIGN KEY ("stream_id") REFERENCES "public"."stream"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stream" ADD CONSTRAINT "stream_channel_id_channel_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channel"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stream_status_history" ADD CONSTRAINT "stream_status_history_stream_id_stream_id_fk" FOREIGN KEY ("stream_id") REFERENCES "public"."stream"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_favorite" ADD CONSTRAINT "user_favorite_user_id_user_profile_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user_profile"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_favorite" ADD CONSTRAINT "user_favorite_channel_id_channel_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channel"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_role_assignment" ADD CONSTRAINT "user_role_assignment_user_id_user_profile_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user_profile"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "channel_slug_idx" ON "channel" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "channel_review_status_idx" ON "channel" USING btree ("review_status");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_platform_link_unique" ON "channel_platform_link" USING btree ("platform","platform_channel_id");--> statement-breakpoint
CREATE INDEX "channel_platform_link_channel_id_idx" ON "channel_platform_link" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX "channel_platform_link_polling_idx" ON "channel_platform_link" USING btree ("last_polled_at");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_message_source_unique" ON "chat_message" USING btree ("stream_id","source_message_id");--> statement-breakpoint
CREATE INDEX "chat_message_stream_posted_idx" ON "chat_message" USING btree ("stream_id","posted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "stream_platform_video_unique" ON "stream" USING btree ("platform","platform_video_id");--> statement-breakpoint
CREATE INDEX "stream_status_scheduled_idx" ON "stream" USING btree ("status","scheduled_start_at");--> statement-breakpoint
CREATE INDEX "stream_channel_status_idx" ON "stream" USING btree ("channel_id","status");--> statement-breakpoint
CREATE INDEX "stream_actual_start_idx" ON "stream" USING btree ("actual_start_at");--> statement-breakpoint
CREATE INDEX "stream_status_history_stream_idx" ON "stream_status_history" USING btree ("stream_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_favorite_unique" ON "user_favorite" USING btree ("user_id","channel_id");--> statement-breakpoint
CREATE INDEX "user_favorite_order_idx" ON "user_favorite" USING btree ("user_id","display_order");--> statement-breakpoint
CREATE INDEX "user_profile_username_idx" ON "user_profile" USING btree ("username");--> statement-breakpoint
CREATE INDEX "websub_event_unprocessed_idx" ON "websub_event" USING btree ("processed_at","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "websub_event_unique" ON "websub_event" USING btree ("platform","platform_video_id");