import {
  pgTable,
  pgSchema,
  uuid,
  text,
  timestamp,
  date,
  boolean,
  integer,
  smallint,
  bigint,
  real,
  jsonb,
  index,
  uniqueIndex,
  unique,
  primaryKey,
  check,
  pgEnum,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/** Private, bounded product measurement. Identities never enter admin payloads. */
export const productUsageControl = pgTable('product_usage_control', {
  scope: text('scope').primaryKey(), startedAt: timestamp('started_at',{withTimezone:true}),
});
export const productUsageDay = pgTable('product_usage_day', {
  scope:text('scope').notNull().references(()=>productUsageControl.scope),day:date('day').notNull(),
  batches:integer('batches').notNull().default(0),identities:integer('identities').notNull().default(0),
  capped:boolean('capped').notNull().default(false),partial:boolean('partial').notNull().default(false),
},t=>[primaryKey({columns:[t.scope,t.day]})]);
export const productUsageDaily = pgTable('product_usage_daily', {
  scope:text('scope').notNull(),day:date('day').notNull(),subject:uuid('subject').notNull(),account:boolean('account').notNull(),
  exposed:integer('exposed').notNull().default(0),attempted:integer('attempted').notNull().default(0),
  succeeded:integer('succeeded').notNull().default(0),failed:integer('failed').notNull().default(0),
  engaged:boolean('engaged').notNull().default(false),
},t=>[primaryKey({columns:[t.scope,t.day,t.account,t.subject]})]);

/** Private control/aggregate rows; no public RLS policies or grants. */
export const youtubeStatusControl = pgTable('youtube_status_control', {
  id: boolean('id').primaryKey().default(true),mode: text('mode').notNull().default('legacy'),
  generation: bigint('generation',{mode:'number'}).notNull().default(0),
  enteredAt: timestamp('entered_at',{withTimezone:true}).notNull().defaultNow(),
  dispatchPaused: boolean('dispatch_paused').notNull().default(false),
  dispatchPausedAt: timestamp('dispatch_paused_at',{withTimezone:true}),strictSince:date('strict_since'),
  reconciledGeneration:bigint('reconciled_generation',{mode:'number'}),
  reconciledAt:timestamp('reconciled_at',{withTimezone:true}),
});
export const youtubeStatusFrame = pgTable('youtube_status_frame', {
  id:boolean('id').primaryKey().default(true),lastFrame:bigint('last_frame',{mode:'number'}).notNull().default(-1),
  cursorVideo:text('cursor_video').notNull().default(''),reconcileGeneration:bigint('reconcile_generation',{mode:'number'}),
});
export const youtubeAdmissionDay = pgTable('youtube_admission_day', {
  usageDate:date('usage_date').primaryKey(),ordinary:integer('ordinary').notNull().default(0),
  comments:integer('comments').notNull().default(0), // Subset of ordinary, never additional quota.
  status:integer('status').notNull().default(0),search:integer('search').notNull().default(0),
  lastKeySuffix:text('last_key_suffix'),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
});

/** Private on-demand evidence allowance, reused each Pacific quota day. */
export const reverseCollaboratorBudget = pgTable('reverse_collaborator_budget', {
  id: boolean('id').primaryKey().default(true),
  usageDate: date('usage_date').notNull(),
  lookups: integer('lookups').notNull().default(0),
  searches: integer('searches').notNull().default(0),
  ordinary: integer('ordinary').notNull().default(0),
}, t => [check('reverse_collaborator_budget_id_check',sql`${t.id}`),
  check('reverse_collaborator_budget_lookups_check',sql`${t.lookups} BETWEEN 0 AND 20`),
  check('reverse_collaborator_budget_searches_check',sql`${t.searches} BETWEEN 0 AND 20`),
  check('reverse_collaborator_budget_ordinary_check',sql`${t.ordinary} BETWEEN 0 AND 60`)]);

/** One private Pacific-day admission row; comment text is never persisted. */
export const youtubeCommentsBudget = pgTable('youtube_comments_budget', {
  id: boolean('id').primaryKey().default(true),
  usageDate: date('usage_date').notNull(),
  unitsReserved: integer('units_reserved').notNull(),
}, t => [check('youtube_comments_budget_id_check', sql`${t.id}`),
  check('youtube_comments_budget_units_reserved_check', sql`${t.unitsReserved} BETWEEN 0 AND 300`)]);

/** Fixed viewer sub-budgets, inside the existing provider totals. */
export const externalRefreshViewerBudget = pgTable('external_refresh_viewer_budget', {
  platform: text('platform').primaryKey(),
  usageDate: date('usage_date').notNull(),
  unitsReserved: integer('units_reserved').notNull(),
}, t => [check('external_refresh_viewer_budget_platform_check', sql`${t.platform} IN ('youtube','twitch')`),
  check('external_refresh_viewer_budget_units_reserved_check', sql`${t.unitsReserved}>=0 AND ${t.unitsReserved}<=CASE WHEN ${t.platform}='youtube' THEN 500 ELSE 256 END`)]);

/** Archive requests and archive-only companion checks, inside the Twitch total. */
export const externalTwitchArchiveBudget = pgTable('external_twitch_archive_budget', {
  id: boolean('id').primaryKey().default(true),
  usageDate: date('usage_date').notNull(),
  unitsReserved: integer('units_reserved').notNull(),
}, t => [check('external_twitch_archive_budget_id_check',sql`${t.id}`),
  check('external_twitch_archive_budget_units_reserved_check',sql`${t.unitsReserved} BETWEEN 0 AND 512`)]);

/** Private current evidence and durable refresh admission; no public grants. */
export const externalLiveControl = pgTable('external_live_control', {
  id: boolean('id').primaryKey().default(true),
  enabled: boolean('enabled').notNull().default(false),
  twitchDay: date('twitch_day').notNull().default(sql`current_date`),
  twitchRequests: integer('twitch_requests').notNull().default(0),
});
export const externalStreamerLiveState = pgTable('external_streamer_live_state', {
  externalStreamerId: uuid('external_streamer_id').notNull(),
  platform: text('platform').notNull(),
  accountKey: text('account_key').notNull(),
  currentStreamId: uuid('current_stream_id'),
  broadcastId: text('broadcast_id'),
  archivePending: boolean('archive_pending').notNull().default(false),
  pendingArchives: jsonb('pending_archives').notNull().default(sql`'[]'::jsonb`),
  state: text('state').notNull().default('checking'),
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  nextCheckAt: timestamp('next_check_at', { withTimezone: true }).notNull().defaultNow(),
  wantedUntil: timestamp('wanted_until', { withTimezone: true }).notNull().defaultNow(),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  eventUntil: timestamp('event_until', { withTimezone: true }),
  leaseToken: uuid('lease_token'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  revision: bigint('revision', { mode: 'number' }).notNull().default(0),
  failures: integer('failures').notNull().default(0),
  /** 0117: a server-granted CR Cup cup-start window (the cadence trigger reads it) and the JST day it was granted for, once. */
  cupWindowUntil: timestamp('cup_window_until', { withTimezone: true }),
  cupWindowDay: date('cup_window_day'),
}, t => ({ pk: primaryKey({ columns: [t.externalStreamerId,t.platform] }) }));
/** 0118: the owner-approved CR Cup discovery windows, one per JST day and at most 45 minutes,
 * which the worker's YouTube pass opens for the listed accounts; private, no public grants. */
export const externalLiveCupSchedule = pgTable('external_live_cup_schedule', {
  day: date('day').primaryKey(),
  opensAt: timestamp('opens_at', { withTimezone: true }).notNull(),
  closesAt: timestamp('closes_at', { withTimezone: true }).notNull(),
}, t => [check('external_live_cup_schedule_length_check', sql`${t.closesAt}>${t.opensAt} AND ${t.closesAt}-${t.opensAt}<=interval '45 minutes'`),
  check('external_live_cup_schedule_day_check', sql`${t.day}=(${t.opensAt} AT TIME ZONE 'Asia/Tokyo')::date`)]);
/** 0118: the accounts a scheduled window is opened for (the 25 non-VSPO YouTube POVs with approved bindings). */
export const externalLiveCupAccount = pgTable('external_live_cup_account', {
  externalStreamerId: uuid('external_streamer_id').primaryKey().references(() => externalStreamer.id),
});

/** Four reusable private rows; UTC windows survive correction worker restarts. */
export const grokCorrectionBudget = pgTable('grok_correction_budget', {
  bucket: text('bucket').primaryKey(),
  hourStart: timestamp('hour_start', { withTimezone: true }).notNull(),
  dayStart: date('day_start').notNull(),
  hourUsed: integer('hour_used').notNull().default(0),
  dayUsed: integer('day_used').notNull().default(0),
}, t => [
  check('grok_correction_budget_bucket_check', sql`${t.bucket} IN ('capabilities','snapshots','corrections','rows')`),
  check('grok_correction_budget_hour_used_check', sql`${t.hourUsed} >= 0`),
  check('grok_correction_budget_day_used_check', sql`${t.dayUsed} >= 0`),
]);

/** Private WebSub verification registry; public roles have no grants/policies. */
export const websubSubscription = pgTable('websub_subscription', {
  callbackKind: text('callback_kind').notNull(),
  platformChannelId: text('platform_channel_id').notNull(),
  topic: text('topic').notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.callbackKind, t.platformChannelId] }),
  check('websub_subscription_callback_kind_check', sql`${t.callbackKind} IN ('youtube', 'clips')`),
]);

/** One private row, reused at Pacific midnight; counts reserved HTTP units. */
export const clipRssFallbackBudget = pgTable('clip_rss_fallback_budget', {
  id: boolean('id').primaryKey().default(true),
  usageDate: date('usage_date').notNull(),
  unitsReserved: integer('units_reserved').notNull(),
  sweepUnitsReserved: integer('sweep_units_reserved').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  check('clip_rss_fallback_budget_id_check', sql`${t.id}`),
  check('clip_rss_fallback_budget_units_reserved_check', sql`${t.unitsReserved} BETWEEN 0 AND 300`),
  check('clip_rss_fallback_budget_sweep_units_reserved_check', sql`${t.sweepUnitsReserved} BETWEEN 0 AND 100`),
  check('clip_rss_fallback_budget_check', sql`${t.sweepUnitsReserved} <= ${t.unitsReserved}`),
]);

// ─────────────────────────────────────────────────────────────────────────────
// Enums
// ─────────────────────────────────────────────────────────────────────────────

export const platformEnum = pgEnum('platform', ['youtube', 'twitch']);
export const streamStatusEnum = pgEnum('stream_status', ['scheduled', 'live', 'ended']);
export const reviewStatusEnum = pgEnum('review_status', ['pending', 'approved', 'rejected']);
export const userRoleEnum = pgEnum('user_role', ['admin', 'moderator']);

// ─────────────────────────────────────────────────────────────────────────────
// User profile (M1)
// ─────────────────────────────────────────────────────────────────────────────

// Supabase owns this schema. Only its stable primary key is declared here;
// local/recovery bootstraps supply a synthetic Auth fixture before migration.
const authUsers = pgSchema('auth').table('users', { id: uuid('id').primaryKey() });

export const userProfile = pgTable(
  'user_profile',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    supabaseUserId: uuid('supabase_user_id').notNull().unique()
      .references(() => authUsers.id, { onDelete: 'cascade' }),
    username: text('username').notNull().unique(),
    displayName: text('display_name').notNull(),
    avatarUrl: text('avatar_url'),
    statusMessage: text('status_message'),
    bio: text('bio'),
    oshiChannelId: uuid('oshi_channel_id'),
    accentColor: text('accent_color'),
    themePreference: text('theme_preference').notNull().default('dark'),
    uiLanguage: text('ui_language').notNull().default('zh-Hant'),
    /**
     * When this viewer ticked "don't show again" on the AI-subtitle accuracy
     * notice (the gate in front of the translated-subtitle rail). Null = show
     * the notice the next time they turn the rail on. Anonymous viewers get
     * the same gate, suppressed only for the browser session — permanent
     * suppression is what an account buys here.
     */
    aiSubtitleNoticeAckAt: timestamp('ai_subtitle_notice_ack_at', { withTimezone: true }),
    subtitleAppearance: jsonb('subtitle_appearance').$type<unknown>(),
    onboardedAt: timestamp('onboarded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('user_profile_username_idx').on(t.username),
    index('user_profile_oshi_channel_idx').on(t.oshiChannelId),
    check(
      'user_profile_ui_language_check',
      sql`${t.uiLanguage} IN ('zh-Hant', 'zh-Hans', 'en', 'ja')`,
    ),
  ],
);

export const userRoleAssignment = pgTable(
  'user_role_assignment',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => userProfile.id, { onDelete: 'cascade' }),
    role: userRoleEnum('role').notNull(),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.role] })],
);

// Product feedback from the settings page and the sidebar dialog. Signed-out
// visitors may submit (migration 0069), so user_id is optional and anonymous
// rows carry a keyed hash of the sender IP instead. Body length and category
// are CHECK-constrained; per-sender / per-day / table-wide volume ceilings
// live in the server action so neither an account farm nor a botnet can fill
// the free-tier database.
export const userFeedback = pgTable(
  'user_feedback',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    /** Null for anonymous submissions. */
    userId: uuid('user_id').references(() => userProfile.id, { onDelete: 'cascade' }),
    /** bug | idea | other */
    category: text('category').notNull(),
    body: text('body').notNull(),
    /** HMAC of the client IP, never the raw address. Set on every new row. */
    ipHash: text('ip_hash'),
    /** Site path the dialog was opened from (bug-report context). */
    pagePath: text('page_path'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('user_feedback_user_created_at_idx').on(t.userId, sql`created_at DESC`),
    index('user_feedback_created_at_idx').on(sql`created_at DESC`),
    index('user_feedback_ip_hash_created_at_idx')
      .on(t.ipHash, sql`created_at DESC`)
      .where(sql`${t.ipHash} IS NOT NULL`),
    index('user_feedback_anon_created_at_idx')
      .on(sql`created_at DESC`)
      .where(sql`${t.userId} IS NULL`),
    check('user_feedback_category_check', sql`${t.category} IN ('bug', 'idea', 'other')`),
    check('user_feedback_body_not_empty_check', sql`length(trim(${t.body})) > 0`),
    check('user_feedback_body_length_check', sql`length(${t.body}) <= 2000`),
    check('user_feedback_sender_check', sql`${t.userId} IS NOT NULL OR ${t.ipHash} IS NOT NULL`),
    check('user_feedback_ip_hash_length_check', sql`${t.ipHash} IS NULL OR length(${t.ipHash}) <= 64`),
    check('user_feedback_page_path_length_check', sql`${t.pagePath} IS NULL OR length(${t.pagePath}) <= 512`),
    check('user_feedback_user_agent_length_check', sql`${t.userAgent} IS NULL OR length(${t.userAgent}) <= 256`),
  ],
);

/**
 * Admin-edited release notes shown on /updates (migration 0104). `items` is
 * the ordered item list; its shape is owned and validated by the web app
 * (`apps/web/lib/release-notes/model.ts`), so it stays untyped here.
 */
export const releaseNote = pgTable(
  'release_note',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    /** JST date the release shipped; also the page anchor. One row per date. */
    releaseDate: date('release_date').notNull(),
    /** draft | published */
    status: text('status').notNull().default('draft'),
    items: jsonb('items').notNull().default(sql`'[]'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [
    unique('release_note_release_date_key').on(t.releaseDate),
    index('release_note_published_date_idx')
      .on(sql`release_date DESC`)
      .where(sql`${t.status} = 'published'`),
    check('release_note_status_check', sql`${t.status} IN ('draft', 'published')`),
    check('release_note_items_array_check', sql`jsonb_typeof(${t.items}) = 'array'`),
    check('release_note_items_size_check', sql`pg_column_size(${t.items}) <= 65536`),
    check('release_note_published_at_check', sql`${t.status} = 'draft' OR ${t.publishedAt} IS NOT NULL`),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Channel registry (M2)
// ─────────────────────────────────────────────────────────────────────────────

export const channel = pgTable(
  'channel',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    slug: text('slug').notNull().unique(),
    displayName: text('display_name').notNull(),
    description: text('description'),
    country: text('country'),
    primaryPlatform: platformEnum('primary_platform').notNull(),
    avatarUrl: text('avatar_url'),
    bannerUrl: text('banner_url'),
    mediaRefreshedAt: timestamp('media_refreshed_at', { withTimezone: true }),
    isActive: boolean('is_active').notNull().default(true),
    reviewStatus: reviewStatusEnum('review_status').notNull().default('pending'),
    // Member metadata (populated for VSpo members via seed-vspo). All optional
    // so non-member channels added through admin/UI keep working unchanged.
    accentColor: text('accent_color'),
    generation: text('generation'),
    legacyTeam: text('legacy_team'),
    debutDate: text('debut_date'),
    birthday: text('birthday'), // MM-DD; year-agnostic.
    xHandle: text('x_handle'),
    /** Secondary/gaming X account, when the member maintains one separate from their main. */
    subXHandle: text('sub_x_handle'),
    /** Member's fan-community emblem (e.g. ☪🐾 for Shinomiya Runa). UTF-8 string. */
    fanmark: text('fanmark'),
    signatureGames: text('signature_games').array(),
    // Lowercase alternative names (kana, romaji, nicknames) used by the
    // client autocomplete index so "shibuhal" / "ハル" / "Hal" all resolve.
    aliases: text('aliases').array(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('channel_slug_idx').on(t.slug),
    index('channel_review_status_idx').on(t.reviewStatus),
  ],
);

export const channelPlatformLink = pgTable(
  'channel_platform_link',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id, { onDelete: 'cascade' }),
    platform: platformEnum('platform').notNull(),
    platformChannelId: text('platform_channel_id').notNull(),
    platformHandle: text('platform_handle'),
    discoveredAt: timestamp('discovered_at', { withTimezone: true }).notNull().defaultNow(),
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
    lastSuccessfulPollAt: timestamp('last_successful_poll_at', { withTimezone: true }),
    pollIntervalSeconds: integer('poll_interval_seconds').notNull().default(300),
    pollLeaseOwner: uuid('poll_lease_owner'),
    pollLeaseExpiresAt: timestamp('poll_lease_expires_at', { withTimezone: true }),
    /**
     * When the hub last confirmed our subscription via GET verification.
     * Written ONLY by the WebSub callback handler — never optimistically
     * by the renewer — so a non-NULL value means YouTube definitely has
     * us registered until this timestamp.
     */
    websubExpiresAt: timestamp('websub_expires_at', { withTimezone: true }),
    /**
     * When the renewer last POSTed a subscribe request to the hub. Used to
     * back off retries: rows whose verification never lands are retried
     * hourly rather than every cron run, so a permanent failure doesn't
     * spam the hub.
     */
    websubSubscribeAttemptedAt: timestamp('websub_subscribe_attempted_at', {
      withTimezone: true,
    }),
  },
  (t) => [
    uniqueIndex('channel_platform_link_unique').on(t.platform, t.platformChannelId),
    index('channel_platform_link_channel_id_idx').on(t.channelId),
    index('channel_platform_link_polling_idx').on(t.lastPolledAt),
    index('channel_platform_link_last_polled_idx').on(t.lastPolledAt),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Streams (M3)
// ─────────────────────────────────────────────────────────────────────────────

export const stream = pgTable(
  'stream',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id, { onDelete: 'cascade' }),
    platform: platformEnum('platform').notNull(),
    platformVideoId: text('platform_video_id').notNull(),
    title: text('title').notNull(),
    /** Exact-title provenance; never refreshed by a status-only write. */
    titleObservedAt: timestamp('title_observed_at', { withTimezone: true }),
    titleObservedHash: text('title_observed_hash'),
    description: text('description'),
    status: streamStatusEnum('status').notNull(),
    scheduledStartAt: timestamp('scheduled_start_at', { withTimezone: true }),
    actualStartAt: timestamp('actual_start_at', { withTimezone: true }),
    actualEndAt: timestamp('actual_end_at', { withTimezone: true }),
    youtubeEvidence: smallint('youtube_evidence').notNull().default(0),
    thumbnailUrl: text('thumbnail_url'),
    concurrentViewers: integer('concurrent_viewers'),
    isHidden: boolean('is_hidden').notNull().default(false),
    /**
     * Provenance for the current visibility state. NULL with `is_hidden` true
     * means a moderator hide (or a legacy row); automatic cleanup stamps a
     * reason so ingest can reverse only its own decision when authoritative
     * upstream evidence later proves the stream was rescheduled or broadcast.
     * `manual_unhide` is the one value that pairs with `is_hidden = false`: a
     * human made the row visible, so the automatic hide sweeps must leave it
     * alone instead of re-hiding it on their next tick.
     */
    hiddenReason: text('hidden_reason'),
    isMembersOnly: boolean('is_members_only').notNull().default(false),
    /**
     * Whether a watchable VOD/archive exists for this row. Twitch sets this
     * false when a live broadcast can't be correlated to a helix/videos entry
     * (channels with VOD archiving disabled). YouTube always true. Used to
     * filter the past-streams UI so un-archived broadcasts don't render as
     * dead links. Default true keeps existing rows visible until a poll
     * refines them.
     */
    hasArchive: boolean('has_archive').notNull().default(true),
    /** Normalized topic slug, populated at ingest time. See packages/db/src/topic.ts. */
    topicSlug: text('topic_slug'),
    /** Upstream Twitch category name (e.g. "Stardew Valley"). Always null for YouTube. */
    gameNameRaw: text('game_name_raw'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('stream_platform_video_unique').on(t.platform, t.platformVideoId),
    index('stream_status_scheduled_idx').on(t.status, t.scheduledStartAt),
    index('stream_channel_status_idx').on(t.channelId, t.status),
    index('stream_actual_start_idx').on(t.actualStartAt),
    index('stream_status_idx')
      .on(t.status)
      .where(sql`is_hidden = false AND status = 'live'`),
    index('stream_topic_slug_idx')
      .on(t.topicSlug)
      .where(sql`is_hidden = false AND topic_slug IS NOT NULL`),
    // Partial indexes for the post-archive-backfill ended-stream queries.
    // See migrations/0010_archive_indexes.sql for the full rationale.
    index('stream_ended_recent_idx')
      .on(sql`actual_end_at DESC`)
      .where(sql`status = 'ended' AND is_hidden = false`),
    index('stream_ended_archive_idx')
      .on(t.channelId, sql`actual_end_at DESC`)
      .where(sql`status = 'ended' AND is_hidden = false`),
    // Narrowed further by has_archive so the past-streams UI walks only
    // the playable subset. See migrations/0019_stream_has_archive.sql.
    index('stream_ended_archive_visible_idx')
      .on(sql`actual_end_at DESC`)
      .where(sql`status = 'ended' AND is_hidden = false AND has_archive = true`),
    // Keyset walk for the event-detection backfill: detect-events pages with a
    // row-value cursor `(created_at, id) < (?, ?)` under
    // `ORDER BY created_at DESC, id DESC`, and both group-events peer scans
    // order by created_at DESC before applying PEER_SCAN_LIMIT. Key order must
    // mirror that ORDER BY for the cursor to be an index range scan rather
    // than a full sort. See migrations/0034_stream_created_at_keyset_idx.sql.
    index('stream_created_at_id_idx').on(sql`created_at DESC`, sql`id DESC`),
    check(
      'stream_hidden_reason_check',
      sql`${t.hiddenReason} IS NULL OR ${t.hiddenReason} IN ('youtube_no_show', 'twitch_schedule_placeholder', 'upstream_gone', 'manual_unhide')`,
    ),
    // Automatic reasons require a hidden row; `manual_unhide` requires a
    // visible one. See migrations/0055_stream_hidden_reason_manual_unhide.sql.
    check(
      'stream_hidden_reason_state_check',
      sql`${t.hiddenReason} IS NULL OR (${t.hiddenReason} = 'manual_unhide') = (${t.isHidden} = false)`,
    ),
  ],
);

/**
 * Provenance for the current `is_hidden` state. NULL = moderator hide (or a
 * visible row nobody has touched). The three automatic values only ever pair
 * with `is_hidden = true`; `manual_unhide` only ever pairs with `false`.
 */
export type StreamHiddenReason =
  | 'youtube_no_show'
  | 'twitch_schedule_placeholder'
  | 'upstream_gone'
  | 'manual_unhide';

export const HIDDEN_REASON_YOUTUBE_NOSHOW = 'youtube_no_show' satisfies StreamHiddenReason;
export const HIDDEN_REASON_TWITCH_SCHEDULE =
  'twitch_schedule_placeholder' satisfies StreamHiddenReason;
export const HIDDEN_REASON_UPSTREAM_GONE = 'upstream_gone' satisfies StreamHiddenReason;
/**
 * A human made this row visible (admin toggle). The automatic hide sweeps
 * skip rows carrying it, so an un-hide is not silently reverted 15 minutes
 * later by the same policy that hid the row in the first place.
 */
export const HIDDEN_REASON_MANUAL_UNHIDE = 'manual_unhide' satisfies StreamHiddenReason;

export const streamStatusHistory = pgTable(
  'stream_status_history',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    streamId: uuid('stream_id')
      .notNull()
      .references(() => stream.id, { onDelete: 'cascade' }),
    fromStatus: streamStatusEnum('from_status'),
    toStatus: streamStatusEnum('to_status').notNull(),
    transitionedAt: timestamp('transitioned_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('stream_status_history_stream_idx').on(t.streamId)],
);

/**
 * Time series of `stream.concurrent_viewers` for the live-stream window.
 * Written by the worker poll loop (see ingest.ts) and queried by the
 * watch-page monitor panel to render the viewer line chart. See
 * migrations/0029_stream_viewer_snapshot.sql for column commentary.
 */
export const streamViewerSnapshot = pgTable(
  'stream_viewer_snapshot',
  {
    streamId: uuid('stream_id')
      .notNull()
      .references(() => stream.id, { onDelete: 'cascade' }),
    sampledAt: timestamp('sampled_at', { withTimezone: true }).notNull().defaultNow(),
    viewers: integer('viewers').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.streamId, t.sampledAt] }),
    check('stream_viewer_snapshot_viewers_nonneg_check', sql`${t.viewers} >= 0`),
  ],
);

/** Five-minute summaries retain observed extrema/endpoints, count and sum. */
export const streamViewerRollup = pgTable('stream_viewer_rollup', {
  streamId: uuid('stream_id').notNull().references(() => stream.id, {onDelete: 'cascade'}),
  bucketStart: timestamp('bucket_start', {withTimezone: true}).notNull(),
  firstAt: timestamp('first_at', {withTimezone: true}).notNull(), firstViewers: integer('first_viewers').notNull(),
  lastAt: timestamp('last_at', {withTimezone: true}).notNull(), lastViewers: integer('last_viewers').notNull(),
  minAt: timestamp('min_at', {withTimezone: true}).notNull(), minViewers: integer('min_viewers').notNull(),
  maxAt: timestamp('max_at', {withTimezone: true}).notNull(), maxViewers: integer('max_viewers').notNull(),
  sampleCount: integer('sample_count').notNull(), viewerSum: bigint('viewer_sum', {mode:'bigint'}).notNull(),
}, t => [primaryKey({columns:[t.streamId,t.bucketStart]})]);
export const viewerRetentionState = pgTable('viewer_retention_state', {
  singleton: boolean('singleton').primaryKey().default(true),
  lastStreamId: uuid('last_stream_id'), lastBucketStart: timestamp('last_bucket_start', {withTimezone: true}), enabled: boolean('enabled').notNull().default(false),
});

// WebSub event inbox — populated by the Next.js callback handler, drained by the worker.
export const websubEvent = pgTable(
  'websub_event',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    platform: platformEnum('platform').notNull(),
    platformChannelId: text('platform_channel_id').notNull(),
    platformVideoId: text('platform_video_id').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (t) => [
    index('websub_event_unprocessed_idx').on(t.processedAt, t.receivedAt),
    uniqueIndex('websub_event_unique').on(t.platform, t.platformVideoId),
  ],
);

/**
 * Outbound notification outbox — the mirror image of `websubEvent` above.
 * That table is the inbox (YouTube pushes in, the worker drains); this one is
 * the outbox (the poll tick writes intent, the worker drains it to Discord).
 *
 * Rows are enqueued inside `applyChannelSnapshot` off the same transition set
 * that feeds `streamStatusHistory`, so both the poll loop and the WebSub
 * callback populate it with no extra read. Drained by
 * apps/worker/src/lib/discord-notify.ts.
 *
 * See migrations/0042_notification_outbox.sql for why delivery is staged in a
 * table rather than POSTed inline, and why (streamId, kind) is unique.
 */
export const notificationOutbox = pgTable(
  'notification_outbox',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    streamId: uuid('stream_id')
      .notNull()
      .references(() => stream.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<NotificationKind>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Terminal timestamp — set for 'sent', 'skipped_stale' AND 'failed'. */
    settledAt: timestamp('settled_at', { withTimezone: true }),
    outcome: text('outcome').$type<NotificationOutcome>(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
  },
  (t) => [
    // The dedupe. One announcement per (stream, kind) for all time, so a
    // flapping scheduled->live->scheduled->live sequence or a re-run backfill
    // collapses to a single ON CONFLICT DO NOTHING no-op.
    uniqueIndex('notification_outbox_stream_kind_unique').on(t.streamId, t.kind),
    index('notification_outbox_pending_idx')
      .on(t.createdAt)
      .where(sql`settled_at IS NULL`),
    check('notification_outbox_kind_check', sql`${t.kind} IN ('live', 'scheduled')`),
    check(
      'notification_outbox_outcome_check',
      sql`${t.outcome} IS NULL OR ${t.outcome} IN ('sent', 'skipped_stale', 'skipped_hidden', 'failed')`,
    ),
    check('notification_outbox_attempts_nonneg_check', sql`${t.attempts} >= 0`),
    check(
      'notification_outbox_settled_pair_check',
      sql`(${t.settledAt} IS NULL) = (${t.outcome} IS NULL)`,
    ),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// LLM stream classification (M-classify)
// ─────────────────────────────────────────────────────────────────────────────
// Sidecar tables populated by the worker's classify-streams pass AFTER the
// poll loop ingests a snapshot. Kept separate from `stream` so the regex
// classifier in topic.ts remains the sole writer of `stream.topic_slug` and
// re-classification is idempotent — a row reappearing here just overwrites,
// no migration of stream rows needed.

export const streamClassification = pgTable(
  'stream_classification',
  {
    streamId: uuid('stream_id')
      .primaryKey()
      .references(() => stream.id, { onDelete: 'cascade' }),
    /** 'gameplay' | 'karaoke' | 'collab' | 'chat' | 'watchalong' | 'other' */
    streamType: text('stream_type').notNull(),
    /** LLM's canonical English game name (e.g. "Apex Legends"). NULL for non-gameplay. */
    gameCanonical: text('game_canonical'),
    /** Slug derived from gameCanonical via the alias map in topic.ts. May differ from stream.topic_slug. */
    resolvedTopicSlug: text('resolved_topic_slug'),
    confidence: real('confidence').notNull(),
    model: text('model').notNull(),
    /** Full structured response. Lets us re-run linking without re-calling the model. */
    rawJson: jsonb('raw_json').notNull(),
    classifiedAt: timestamp('classified_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('stream_classification_classified_at_idx').on(sql`classified_at DESC`),
    check(
      'stream_classification_confidence_check',
      sql`${t.confidence} BETWEEN 0 AND 1`,
    ),
  ],
);

/**
 * Category box art, one row per distinct game name the classifier has
 * emitted. The `/category` directory draws a Twitch-style portrait wall, and
 * YouTube offers no category art at all, so the worker's daily
 * `refresh-category-art` job asks Twitch's category catalog (Helix
 * `/games?name=` then `/search/categories`) once per name and remembers the
 * answer here — including a miss, so an unmatched name is not re-queried
 * every night.
 *
 * `game_key` is `lower(trim(game_canonical))`, the same fold the directory
 * groups by. `box_art_url` keeps Twitch's `{width}x{height}` template so the
 * page picks the size it renders at.
 */
export const categoryArt = pgTable('category_art', {
  gameKey: text('game_key').primaryKey(),
  twitchGameId: text('twitch_game_id'),
  /** Twitch's canonical spelling of the matched category. */
  matchedName: text('matched_name'),
  /** URL template with `{width}x{height}`; NULL when nothing matched. */
  boxArtUrl: text('box_art_url'),
  /** 'twitch-exact' | 'twitch-search' | 'none' */
  source: text('source').notNull(),
  checkedAt: timestamp('checked_at', { withTimezone: true }).notNull().defaultNow(),
});

// Translated subtitle tracks for the watch-page subtitle rail. Populated
// manually by scripts/subtitle-backfill.mjs (local codex run) — no worker
// writes here. Served through /api/subtitles with long CDN caching so
// viewer traffic doesn't hit Postgres per view. `cues` is the full
// [{s,e,ja,zh}] array (~100-400KB per stream, TOASTed).
export const subtitleTrack = pgTable(
  'subtitle_track',
  {
    platform: text('platform').notNull(),
    platformVideoId: text('platform_video_id').notNull(),
    targetLang: text('target_lang').notNull().default('zh-Hant'),
    sourceLang: text('source_lang').notNull(),
    model: text('model').notNull(),
    // Cue times are integer milliseconds; NULL only after verified object publication.
    cues: jsonb('cues'),
    payloadKey: text('payload_key'),
    payloadSha256: text('payload_sha256'),
    payloadBytes: integer('payload_bytes'),
    cueCount: integer('cue_count'),
    /** Immutable identity for the exact cue payload currently published. */
    revision: uuid('revision').notNull().defaultRandom(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.platform, t.platformVideoId, t.targetLang] })],
);

// Untranslated ASR sources. Keeping these out of subtitle_track prevents
// source-only uploads from setting the site's translated-subtitle flags.
export const subtitleTranscript = pgTable(
  'subtitle_transcript',
  {
    platform: text('platform').notNull(),
    platformVideoId: text('platform_video_id').notNull(),
    sourceLang: text('source_lang').notNull(),
    model: text('model').notNull(),
    document: jsonb('document').notNull(),
    sourceFileSha256: text('source_file_sha256').notNull(),
    sourceBytes: integer('source_bytes').notNull(),
    audioDurationMs: integer('audio_duration_ms').notNull(),
    cueCount: integer('cue_count').notNull(),
    batchId: text('batch_id').notNull(),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.platform, t.platformVideoId, t.sourceLang] })],
);

// Superseded subtitle payloads retained beyond the API CDN lifetime so a
// report from a still-cached response resolves against exactly what the viewer
// saw. The local publisher prunes rows older than nine days on each publish.
export const subtitleTrackRevision = pgTable(
  'subtitle_track_revision',
  {
    platform: text('platform').notNull(),
    platformVideoId: text('platform_video_id').notNull(),
    targetLang: text('target_lang').notNull(),
    revision: uuid('revision').notNull(),
    sourceLang: text('source_lang').notNull(),
    model: text('model').notNull(),
    // Cue times are integer milliseconds; NULL only after verified object publication.
    cues: jsonb('cues'),
    payloadKey: text('payload_key'),
    payloadSha256: text('payload_sha256'),
    payloadBytes: integer('payload_bytes'),
    cueCount: integer('cue_count'),
    supersededAt: timestamp('superseded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      columns: [t.platform, t.platformVideoId, t.targetLang, t.revision],
    }),
    index('subtitle_track_revision_superseded_at_idx').on(t.supersededAt),
  ],
);

// Private, feedback-only download precharge; no anonymous per-viewer writes.
export const subtitleFeedbackDownloadBudget = pgTable('subtitle_feedback_download_budget', {
  singleton: boolean('singleton').primaryKey().default(true),
  day: date('day').notNull(),
  bytes: integer('bytes').notNull(),
});

// Structured viewer feedback for one exact subtitle cue. Text snapshots are
// copied from the submitted immutable revision by the server action (never
// accepted from the browser). There is intentionally no FK to either track
// table: revision history expires, but the report snapshot must not.
export const subtitleCueFeedback = pgTable(
  'subtitle_cue_feedback',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => userProfile.id, { onDelete: 'cascade' }),
    platform: text('platform').notNull(),
    platformVideoId: text('platform_video_id').notNull(),
    targetLang: text('target_lang').notNull(),
    trackRevision: uuid('track_revision').notNull(),
    sourceLang: text('source_lang').notNull(),
    model: text('model').notNull(),
    cueStartMs: integer('cue_start_ms').notNull(),
    cueEndMs: integer('cue_end_ms').notNull(),
    sourceText: text('source_text').notNull(),
    translatedText: text('translated_text').notNull(),
    /** transcription | translation | name_or_term | missing_or_extra | timing */
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('subtitle_cue_feedback_user_cue_reason_idx').on(
      t.userId,
      t.platform,
      t.platformVideoId,
      t.targetLang,
      t.trackRevision,
      t.cueStartMs,
      t.cueEndMs,
      t.reason,
    ),
    index('subtitle_cue_feedback_track_cue_idx').on(
      t.platform,
      t.platformVideoId,
      t.targetLang,
      t.trackRevision,
      t.cueStartMs,
    ),
    index('subtitle_cue_feedback_created_at_idx').on(sql`created_at DESC`),
    check(
      'subtitle_cue_feedback_platform_check',
      sql`${t.platform} IN ('youtube', 'twitch')`,
    ),
    check(
      'subtitle_cue_feedback_reason_check',
      sql`${t.reason} IN ('transcription', 'translation', 'name_or_term', 'missing_or_extra', 'timing')`,
    ),
    check(
      'subtitle_cue_feedback_time_check',
      sql`${t.cueStartMs} >= 0 AND ${t.cueEndMs} > ${t.cueStartMs}`,
    ),
  ],
);

// Transient pipeline state for the local subtitle runner, surfaced on watch
// pages as a pending/processing pill. The launchd runner stamps 'queued' for
// every candidate each 15-min tick and the backfill script writes stage
// transitions (downloading → asr → translating) with throttled progress;
// rows are deleted on publish (the subtitle_track row takes over) and swept
// when stale. Read only by /api/subtitles' miss path, behind CDN caching.
export const subtitleJobStatus = pgTable(
  'subtitle_job_status',
  {
    platform: text('platform').notNull(),
    platformVideoId: text('platform_video_id').notNull(),
    /** 'queued' | 'downloading' | 'asr' | 'translating' */
    stage: text('stage').notNull(),
    /** 0-100 within the current stage; null when indeterminate. */
    pct: integer('pct'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.platform, t.platformVideoId] })],
);

// Non-roster streamers (Holo, Niji, indies, …) mentioned in a host's
// description via a YouTube/Twitch URL or @handle. The poll loop NEVER
// tracks these channels — this table is purely a side-record so the chip
// strip can render "feat. <external name>" and link out instead of pinning
// a real roster member that doesn't exist.
//
// Rows land via the classifier's URL-extraction pass: a regex pulls every
// channel URL from the description, drops anything that resolves to a
// roster member (by handle / platform_channel_id), and upserts the rest
// here. Each row is review_status='pending' by default; an admin promotes
// it to 'approved' once they've sanity-checked the display name + avatar.
// Approved rows can chip; pending rows can't (mirrors stream_collaborator).
export const externalStreamer = pgTable(
  'external_streamer',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    /**
     * What the extractor pulled — typically the @handle ("kkb_yumi") or a
     * legacy channel id ("UCxxxx"). Used as the dedup fallback when no
     * platform_handle / platform_channel_id is set.
     */
    rawName: text('raw_name').notNull(),
    /** Admin-cleaned label for the chip ("Kohaku Yumi"). NULL until reviewed. */
    displayName: text('display_name'),
    /** 'youtube' | 'twitch' | free text for future platforms. */
    platform: text('platform'),
    /** Full URL the regex extracted, kept for admin review. */
    channelUrl: text('channel_url'),
    /** Bare handle, lowercased pre-insert ("kkb_yumi"). NULL when channel_id-only. */
    platformHandle: text('platform_handle'),
    /** Legacy YouTube channel id ("UC…"). NULL when handle-only. */
    platformChannelId: text('platform_channel_id'),
    /**
     * Second platform the same person broadcasts on. FPS streamers usually
     * pair a Twitch main with a YouTube channel; VTubers the reverse. One
     * identity, two slots: the chip strip, avatar and aliases stay unified,
     * and the worker snapshots BOTH slots when materialising the temp watch
     * page (Twitch first — Helix has no daily quota). A talent's second
     * channel on the SAME platform does not fit here and stays a separate
     * identity. These columns were hand-applied with the closed PR #310 and
     * sat unread until migration 0062 declared them.
     */
    secondaryPlatform: text('secondary_platform'),
    /** Bare handle / Twitch login on the secondary platform. */
    secondaryHandle: text('secondary_handle'),
    /** YouTube UC… id or Twitch numeric user id on the secondary platform. */
    secondaryChannelId: text('secondary_channel_id'),
    secondaryChannelUrl: text('secondary_channel_url'),
    /** Admin-supplied avatar — extractor doesn't fetch images. */
    avatarUrl: text('avatar_url'),
    /**
     * Alternate names the trigram verifier should also score against —
     * typically the JP-form (`かみと`, `カミト`) of a romanised display_name,
     * or a stage name + real name pair. Mirrors `channel.aliases`. Defaults
     * to an empty array; admins curate per-row from /admin/external-streamers.
     */
    aliases: text('aliases').array().notNull().default(sql`ARRAY[]::text[]`),
    /** First stream where the URL surfaced. Helps the reviewer locate context. */
    firstSeenStreamId: uuid('first_seen_stream_id').references(() => stream.id, {
      onDelete: 'set null',
    }),
    reviewStatus: reviewStatusEnum('review_status').notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Two partial-unique indexes — a row may carry handle OR channel_id OR
    // both. When both are present each one still has to be unique.
    uniqueIndex('external_streamer_handle_unique')
      .on(sql`lower(${t.platformHandle})`)
      .where(sql`${t.platformHandle} IS NOT NULL`),
    uniqueIndex('external_streamer_channel_id_unique')
      .on(sql`lower(${t.platformChannelId})`)
      .where(sql`${t.platformChannelId} IS NOT NULL`),
    // Fallback dedup when neither handle nor channel_id is set (rare).
    uniqueIndex('external_streamer_raw_name_unique').on(sql`lower(${t.rawName})`),
    uniqueIndex('external_streamer_secondary_handle_unique')
      .on(sql`lower(${t.secondaryHandle})`)
      .where(sql`${t.secondaryHandle} IS NOT NULL`),
    uniqueIndex('external_streamer_secondary_channel_id_unique')
      .on(sql`lower(${t.secondaryChannelId})`)
      .where(sql`${t.secondaryChannelId} IS NOT NULL`),
    check(
      'external_streamer_secondary_distinct_check',
      sql`${t.secondaryPlatform} IS NULL OR ${t.secondaryPlatform} <> ${t.platform}`,
    ),
    // Owner-verified unrelated account; enforce for all writer lanes.
    check(
      'external_streamer_wrong_kamito_account_check',
      sql`NOT (
  lower(coalesce(${t.platformChannelId}, '')) = 'ucupdgqgfa4rw7mklvk7wwyg'
  OR lower(coalesce(${t.secondaryChannelId}, '')) = 'ucupdgqgfa4rw7mklvk7wwyg'
  OR (lower(coalesce(${t.platform}, 'youtube')) = 'youtube' AND (
    lower(ltrim(btrim(coalesce(${t.platformHandle}, '')), '@')) IN ('kamitochannel', 'ucupdgqgfa4rw7mklvk7wwyg')
    OR lower(ltrim(btrim(${t.rawName}), '@')) IN ('kamitochannel', 'ucupdgqgfa4rw7mklvk7wwyg')
  ))
  OR (lower(coalesce(${t.secondaryPlatform}, 'youtube')) = 'youtube'
    AND lower(ltrim(btrim(coalesce(${t.secondaryHandle}, '')), '@')) IN ('kamitochannel', 'ucupdgqgfa4rw7mklvk7wwyg'))
  OR public.is_blocked_kamito_account_url(${t.channelUrl})
  OR public.is_blocked_kamito_account_url(${t.secondaryChannelUrl})
)`,
    ),
    index('external_streamer_review_idx').on(t.reviewStatus, sql`created_at DESC`),
  ],
);

// Temporary watch-page records for approved external_streamer channels
// detected in a host VSPO stream's description.
//
// Spawned by apps/worker/src/lib/external-stream-fetch.ts via a single
// youtubeAdapter.fetchChannelSnapshot() call when the classifier finds an
// approved external collab in a host stream. The channel is NEVER added
// to the regular poll loop — last_polled_at is stamped once and never
// refreshed.
//
// /watch/[platform]/[videoId] in the web app falls back to this table
// when no roster `stream` row matches, rendering a minimal temp page
// with the YouTube embed + the external talent's identity. The chip
// strip + multi-view banner on a host page route to this temp page
// instead of off-site as long as expires_at > now().
export const externalStream = pgTable(
  'external_stream',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    externalStreamerId: uuid('external_streamer_id')
      .notNull()
      .references(() => externalStreamer.id, { onDelete: 'cascade' }),
    platform: platformEnum('platform').notNull(),
    platformVideoId: text('platform_video_id').notNull(),
    title: text('title'),
    description: text('description'),
    thumbnailUrl: text('thumbnail_url'),
    status: streamStatusEnum('status').notNull().default('scheduled'),
    scheduledStartAt: timestamp('scheduled_start_at', { withTimezone: true }),
    actualStartAt: timestamp('actual_start_at', { withTimezone: true }),
    actualEndAt: timestamp('actual_end_at', { withTimezone: true }),
    /** Host VSPO stream that triggered the snapshot. */
    detectedViaStreamId: uuid('detected_via_stream_id').references(() => stream.id, {
      onDelete: 'set null',
    }),
    /**
     * When the temp watch page returns 404. Set on insert from:
     *   actual_end_at + 24h  (post-stream grace)
     *   actual_start_at + 36h (long-stream fallback)
     *   scheduled_start_at + 36h (pre-stream)
     *   else now() + 36h
     * A nightly cleanup deletes after expires_at + 7d.
     */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Last provider discovery snapshot (worker-owned). */
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
    /** Shared watch-request status-check cooldown; independent of worker discovery. */
    watchStatusCheckedAt: timestamp('watch_status_checked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('external_stream_platform_video_unique').on(t.platform, t.platformVideoId),
    index('external_stream_streamer_idx').on(t.externalStreamerId),
    index('external_stream_expires_idx').on(t.expiresAt),
    index('external_stream_status_idx').on(t.status, t.expiresAt),
  ],
);

/**
 * Which writer lane produced a stream_collaborator row:
 *  - 'llm'             — classify-streams.ts LLM pass (roster + external lanes)
 *  - 'regex'           — classify-streams.ts URL/handle regex extractor
 *  - 'reverse_mention' — link-reverse-mentions.ts implicit mention pass
 *
 * See collab-provenance.ts for the predicate readers use.
 */
// NOTE: the DB CHECK additionally admits 'manual:grok-review' — first-row
// seeds and sibling-POV copies inserted out-of-band by the grok-second-pass
// reviewer (migration 0048). It
// is deliberately NOT in this union: no worker code path may write it.
export type StreamCollaboratorSource = 'llm' | 'regex' | 'reverse_mention';

export const streamCollaborator = pgTable(
  'stream_collaborator',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    streamId: uuid('stream_id')
      .notNull()
      .references(() => stream.id, { onDelete: 'cascade' }),
    /** Literal name as the LLM extracted it from title/description. */
    rawName: text('raw_name').notNull(),
    /** Trigram-verified roster match. NULL when no roster row scored above threshold. */
    matchedChannelId: uuid('matched_channel_id').references(() => channel.id, {
      onDelete: 'set null',
    }),
    /**
     * Non-roster channel this collaborator points to (Holo, Niji, indie…).
     * Mutually exclusive with matchedChannelId in practice — the URL
     * extractor only writes external rows, the LLM linker only writes
     * roster rows.
     */
    externalYoutubeStreamId: uuid('external_youtube_stream_id').references(() => externalStream.id, { onDelete: 'set null' }),
    externalTwitchStreamId: uuid('external_twitch_stream_id').references(() => externalStream.id, { onDelete: 'set null' }),
    externalStreamerId: uuid('external_streamer_id').references(
      () => externalStreamer.id,
      { onDelete: 'set null' },
    ),
    /** pg_trgm similarity score for the matched channel, 0..1. */
    matchScore: real('match_score'),
    /** LLM's confidence the rawName actually appears in the source text. */
    confidence: real('confidence').notNull(),
    reviewStatus: reviewStatusEnum('review_status').notNull().default('pending'),
    /**
     * Which writer lane produced this row — the provenance every cleanup and
     * reconcile pass used to infer from fragile combinations of the nullable
     * columns above (see collab-provenance.ts). NULL only on rows written by
     * code older than the column, between the migration and the deploy.
     */
    source: text('source').$type<StreamCollaboratorSource>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('stream_collaborator_stream_raw_unique').on(t.streamId, t.rawName),
    index('stream_collaborator_stream_idx').on(t.streamId),
    index('stream_collaborator_external_idx')
      .on(t.externalStreamerId)
      .where(sql`external_streamer_id IS NOT NULL`),
    index('stream_collaborator_pending_idx')
      .on(sql`created_at DESC`)
      .where(sql`review_status = 'pending'`),
    check(
      'stream_collaborator_confidence_check',
      sql`${t.confidence} BETWEEN 0 AND 1`,
    ),
    check(
      'stream_collaborator_match_score_check',
      sql`${t.matchScore} IS NULL OR (${t.matchScore} BETWEEN 0 AND 1)`,
    ),
    check(
      'stream_collaborator_xor_check',
      sql`NOT (${t.matchedChannelId} IS NOT NULL AND ${t.externalStreamerId} IS NOT NULL)`,
    ),
    check(
      'stream_collaborator_source_check',
      sql`${t.source} IS NULL OR (${t.source} IN ('llm', 'regex', 'reverse_mention', 'manual:grok-review'))`,
    ),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Stream events (collab grouping)
// ─────────────────────────────────────────────────────────────────────────────
// A stream_event is a "thing many streams belong to at once" — typically a
// tournament or organized collab where N members each broadcast their own POV
// of the same activity. Detection runs after stream_classification:
//
//   1. hashtag method — title contains a non-generic #hashtag that ALSO appears
//      in ≥2 streams from DIFFERENT channels within a 24h window. The hashtag
//      becomes the event_tag and groups them.
//   2. collab_overlap method — two live streams share ≥2 collaborator channels
//      (verified via stream_collaborator). Used as a fallback when no shared
//      hashtag fires.
//
// A stream belongs to AT MOST one event — enforced by stream_id being the PK
// of stream_event_stream. Re-detection rewrites the row (UPSERT). If two
// detection methods both fire for the same stream, the first one wins; the
// admin can manually re-assign via the review UI.

export const streamEvent = pgTable(
  'stream_event',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    /** Stable URL slug, derived from eventTag + earliest start month. */
    slug: text('slug').notNull().unique(),
    /** Display name; defaults to eventTag, may be edited by admins. */
    title: text('title').notNull(),
    /**
     * Anchor hashtag for hashtag-method events, e.g. "ぶいすぽわんにゃんバトル".
     * NULL for collab_overlap events (no shared hashtag).
     */
    eventTag: text('event_tag'),
    /** 'hashtag' | 'collab_overlap' | 'bracket'. */
    detectionMethod: text('detection_method').notNull(),
    /**
     * Curated one-liner shown on the home "watch together" banner and in the
     * multi-view picker, keyed by locale: `{"ja": …, "en": …, "zh-Hant": …,
     * "zh-Hans": …}`. Written by the stream-health routine after web research
     * (apply.mjs `set-event-description`, which writes every locale in one
     * action); NULL until curated. The UI resolves the viewer's locale with
     * a ja→zh-Hant→zh-Hans→en fallback chain (`pickLocalizedText`).
     */
    description: jsonb('description').$type<Record<string, string>>(),
    /**
     * Curation opt-OUT for the home banner. The banner auto-derives from live
     * membership so new events appear instantly; the routine sets this to
     * hide junk groupings (accidental collab_overlap clusters, self-brand
     * tags) instead of gating real events behind approval.
     */
    bannerHidden: boolean('banner_hidden').notNull().default(false),
    /** Earliest scheduled/actual start of any participating stream. */
    startsAt: timestamp('starts_at', { withTimezone: true }),
    /** Latest actualEndAt; NULL while any participant is live/scheduled. */
    endsAt: timestamp('ends_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Partial unique index — an eventTag uniquely identifies a hashtag-method
    // event, but collab_overlap events have NULL eventTag and shouldn't
    // collide with each other.
    uniqueIndex('stream_event_event_tag_unique')
      .on(t.eventTag)
      .where(sql`${t.eventTag} IS NOT NULL`),
    index('stream_event_active_idx')
      .on(sql`updated_at DESC`)
      .where(sql`ends_at IS NULL`),
    check(
      'stream_event_detection_method_check',
      sql`${t.detectionMethod} IN ('hashtag', 'collab_overlap', 'bracket')`,
    ),
  ],
);

export const streamEventStream = pgTable(
  'stream_event_stream',
  {
    /** PK enforces "a stream belongs to AT MOST one event". */
    streamId: uuid('stream_id')
      .primaryKey()
      .references(() => stream.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => streamEvent.id, { onDelete: 'cascade' }),
    /** Trace of WHY we attached the stream — e.g. "hashtag:ぶいすぽわんにゃんバトル". */
    addedReason: text('added_reason'),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('stream_event_stream_event_idx').on(t.eventId)],
);

// ─────────────────────────────────────────────────────────────────────────────
// Chat ingestion (M-chat)
// ─────────────────────────────────────────────────────────────────────────────
// Live and replay chat ingestion driven by masterchat. We do NOT store the
// full chat firehose — only notable events that earn their place:
//
//   • superchats / super stickers (paid)
//   • messages pinned by mod/owner
//   • messages from the channel owner or a designated moderator
//   • messages from authors whose youtube_channel_id matches a row in our
//     `channel` table — the "another VSpo member commented" signal.
//
// Member-only "green" messages are NOT persisted. Members-only streams are
// skipped entirely (chat_ingest_state.status='skipped') because anonymous
// masterchat fetches return nothing for them.
//
// event_type is priority-resolved when an action fits multiple categories.
// Priority high→low: superchat, super_sticker, pinned, owner_message,
// moderator_message, roster_member_chat. A roster-member SC lands as
// 'superchat' with author_channel_uuid set, not 'roster_member_chat'.

export type ChatEventType =
  | 'superchat'
  | 'super_sticker'
  | 'pinned'
  | 'owner_message'
  | 'moderator_message'
  | 'roster_member_chat';

export type ChatIngestMode = 'live' | 'replay';
export type ChatIngestStatus = 'active' | 'completed' | 'error' | 'skipped';

export const chatEvent = pgTable(
  'chat_event',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    streamId: uuid('stream_id')
      .notNull()
      .references(() => stream.id, { onDelete: 'cascade' }),
    /** YouTube/masterchat action id. Unique per stream — re-ingest is idempotent. */
    actionId: text('action_id').notNull(),
    eventType: text('event_type').$type<ChatEventType>().notNull(),
    /** YouTube's external channel id for the chatter. */
    authorChannelId: text('author_channel_id').notNull(),
    authorDisplayName: text('author_display_name').notNull(),
    authorPhotoUrl: text('author_photo_url'),
    /**
     * Non-NULL iff the chatter matches a row in our `channel` table.
     * Denormalized from authorChannelId via channel_platform_link at ingest;
     * skips a JOIN on the watch-page hot path.
     */
    authorChannelUuid: uuid('author_channel_uuid').references(() => channel.id, {
      onDelete: 'set null',
    }),
    isOwner: boolean('is_owner').notNull().default(false),
    isModerator: boolean('is_moderator').notNull().default(false),
    isVerified: boolean('is_verified').notNull().default(false),
    /** Message body. NULL for super_sticker. */
    message: text('message'),
    /**
     * SC amount in micros of the ORIGINAL currency
     * (e.g. 1.00 USD → 1_000_000). We do NOT normalize to USD —
     * watch-page totals render grouped by currency. NULL for non-paid.
     * `mode: 'number'` is safe up to 2^53; any plausible SC fits.
     */
    amountMicros: bigint('amount_micros', { mode: 'number' }),
    currency: text('currency'),
    /** YouTube SC tier background colour (#rrggbb). Drives chip styling. */
    bodyBackgroundColor: text('body_background_color'),
    tsEmitted: timestamp('ts_emitted', { withTimezone: true }).notNull(),
    /**
     * Seconds from stream.actualStartAt to tsEmitted. NULL until the stream's
     * actual_start_at is known. Powers click-to-seek (?t=X).
     */
    tsOffsetSeconds: integer('ts_offset_seconds'),
    /** Versioned presentation JSON (message runs / sticker URL); legacy rows contain full actions. */
    rawJson: jsonb('raw_json').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('chat_event_stream_action_unique').on(t.streamId, t.actionId),
    index('chat_event_stream_ts_idx').on(t.streamId, t.tsEmitted),
    index('chat_event_stream_type_idx').on(t.streamId, t.eventType),
    index('chat_event_roster_appearances_idx')
      .on(t.streamId)
      .where(sql`author_channel_uuid IS NOT NULL`),
    index('chat_event_author_channel_idx')
      .on(t.authorChannelUuid, sql`ts_emitted DESC`)
      .where(sql`author_channel_uuid IS NOT NULL`),
    check(
      'chat_event_event_type_check',
      sql`${t.eventType} IN ('superchat', 'super_sticker', 'pinned', 'owner_message', 'moderator_message', 'roster_member_chat')`,
    ),
    check(
      'chat_event_sc_pair_check',
      sql`(${t.amountMicros} IS NULL) = (${t.currency} IS NULL)`,
    ),
    check(
      'chat_event_sc_only_paid_check',
      sql`${t.amountMicros} IS NULL OR ${t.eventType} IN ('superchat', 'super_sticker')`,
    ),
    check(
      'chat_event_roster_chat_requires_match_check',
      sql`${t.eventType} <> 'roster_member_chat' OR ${t.authorChannelUuid} IS NOT NULL`,
    ),
  ],
);

export const chatIngestState = pgTable(
  'chat_ingest_state',
  {
    streamId: uuid('stream_id')
      .primaryKey()
      .references(() => stream.id, { onDelete: 'cascade' }),
    mode: text('mode').$type<ChatIngestMode>().notNull(),
    status: text('status').$type<ChatIngestStatus>().notNull().default('active'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    lastEventTs: timestamp('last_event_ts', { withTimezone: true }),
    totalMessagesSeen: integer('total_messages_seen').notNull().default(0),
    uniqueChattersSeen: integer('unique_chatters_seen').notNull().default(0),
    peakMessagesPerMinute: integer('peak_messages_per_minute').notNull().default(0),
    /** SC totals grouped by currency: { "JPY": 45000000, "USD": 12000000 } in micros. */
    scTotalsByCurrency: jsonb('sc_totals_by_currency')
      .$type<Record<string, number>>()
      .notNull()
      .default({}),
    eventsPersisted: integer('events_persisted').notNull().default(0),
    errorMessage: text('error_message'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('chat_ingest_state_active_idx')
      .on(sql`updated_at DESC`)
      .where(sql`status = 'active'`),
    check('chat_ingest_state_mode_check', sql`${t.mode} IN ('live', 'replay')`),
    check(
      'chat_ingest_state_status_check',
      sql`${t.status} IN ('active', 'completed', 'error', 'skipped')`,
    ),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// YouTube quota tracking
// ─────────────────────────────────────────────────────────────────────────────
// Google does not expose live quota usage via API. We record our own
// estimate per call, aggregated per (date, api_key_suffix), so the /admin
// surface can warn before we hit the daily ceiling.
//
// Cost reference (units, per YouTube Data API v3 docs):
//   channels.list           1
//   playlistItems.list      1
//   videos.list             1
//   search.list           100  (avoided in this codebase)

export const youtubeQuotaUsage = pgTable(
  'youtube_quota_usage',
  {
    // Migration 0003 declares the column as `date NOT NULL`. The previous
    // `timestamp(...)` declaration here was a Drizzle/Postgres type mismatch;
    // `date` matches the actual column type and matches what `current_date`
    // in the SUM read-side query compares against.
    usageDate: date('usage_date', { mode: 'string' }).notNull(),
    apiKeySuffix: text('api_key_suffix').notNull(), // last 6 chars of key, never the full key
    unitsUsed: integer('units_used').notNull().default(0),
    callsCount: integer('calls_count').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.usageDate, t.apiKeySuffix] }),
    index('youtube_quota_usage_date_idx').on(t.usageDate),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// User favorites (M7)
// ─────────────────────────────────────────────────────────────────────────────

export const userFavorite = pgTable(
  'user_favorite',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => userProfile.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id, { onDelete: 'cascade' }),
    displayOrder: integer('display_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('user_favorite_unique').on(t.userId, t.channelId),
    index('user_favorite_order_idx').on(t.userId, t.displayOrder),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Stream notes / bookmarks
// ─────────────────────────────────────────────────────────────────────────────
// Viewer-authored annotations on a stream. `position_seconds` pins the note
// to a playback position when known (archive / replay); for live streams
// where the viewer can't seek back, the column is NULL and only `created_at`
// is meaningful. Cascades on both user and stream — deleting either drops
// the notebook.

export const streamNote = pgTable(
  'stream_note',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => userProfile.id, { onDelete: 'cascade' }),
    streamId: uuid('stream_id')
      .notNull()
      .references(() => stream.id, { onDelete: 'cascade' }),
    positionSeconds: integer('position_seconds'),
    body: text('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('stream_note_user_stream_created_idx').on(
      t.userId,
      t.streamId,
      sql`created_at DESC`,
    ),
    check('stream_note_body_not_empty_check', sql`length(trim(${t.body})) > 0`),
    check('stream_note_body_length_check', sql`length(${t.body}) <= 2000`),
    check(
      'stream_note_position_nonneg_check',
      sql`${t.positionSeconds} IS NULL OR ${t.positionSeconds} >= 0`,
    ),
  ],
);

// Private, fixed-cardinality capacity sample shared by every note writer.
// Reservations are never refunded by deletes; only a new physical sample can
// release them. No scheduled task or page read touches this table.
export const noteStorageBudget = pgTable('note_storage_budget', {
  id: integer('id').primaryKey(),
  measuredDatabaseBytes: bigint('measured_database_bytes', { mode: 'number' }).notNull().default(0),
  measuredAt: timestamp('measured_at', { withTimezone: true }),
  reservedBytes: bigint('reserved_bytes', { mode: 'number' }).notNull().default(0),
}, (t) => [
  check('note_storage_budget_id_check', sql`${t.id} = 1`),
  check('note_storage_budget_measured_database_bytes_check', sql`${t.measuredDatabaseBytes} >= 0`),
  check('note_storage_budget_reserved_bytes_check', sql`${t.reservedBytes} >= 0`),
]);

// One reusable daily admission row per configured LLM model, never a history
// row per request/day. The worker owns atomic reservation before each HTTP call.
export const llmRequestBudget = pgTable('llm_request_budget', {
  model: text('model').primaryKey(),
  usageDate: date('usage_date', { mode: 'string' }).notNull(),
  requestsReserved: integer('requests_reserved').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [check('llm_request_budget_requests_reserved_check', sql`${t.requestsReserved} >= 0`)]);

// ─────────────────────────────────────────────────────────────────────────────
// Watch history / resume
// ─────────────────────────────────────────────────────────────────────────────
// One row per (user, stream) — a *progress* row, not an append-only event log
// like `listening_event`. The watch page heartbeats every 30s while a stream
// is playing, so an event log would grow by ~120 rows/hour/viewer and push
// real egress on a project that has already had two Supabase egress incidents.
// Upserting a single row keeps the table bounded at streams-actually-watched.
//
// `position_seconds` is the resume point and NULL for live streams — there is
// no meaningful position to return to on a broadcast the viewer can't seek
// back through. Same call `stream_note` already makes for its own position
// column. `max_position_seconds` is the high-water mark, so re-watching the
// opening of a finished archive doesn't un-finish it. `duration_seconds` is
// reported by the player (YouTube `getDuration()` / Twitch `getDuration()`)
// because `stream` itself has no duration column and
// `actual_end_at - actual_start_at` overstates a VOD's playable length.

export const streamWatchProgress = pgTable(
  'stream_watch_progress',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => userProfile.id, { onDelete: 'cascade' }),
    streamId: uuid('stream_id')
      .notNull()
      .references(() => stream.id, { onDelete: 'cascade' }),
    /** Resume point. NULL while the stream is live. */
    positionSeconds: integer('position_seconds'),
    /** High-water mark across every visit; never decreases. */
    maxPositionSeconds: integer('max_position_seconds'),
    /** Playable length as the player reports it, when it reports one. */
    durationSeconds: integer('duration_seconds'),
    firstWatchedAt: timestamp('first_watched_at', { withTimezone: true }).notNull().defaultNow(),
    lastWatchedAt: timestamp('last_watched_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('stream_watch_progress_unique').on(t.userId, t.streamId),
    // The /history page's only read: this user's rows, newest first.
    index('stream_watch_progress_user_recent_idx').on(t.userId, sql`last_watched_at DESC`),
    check(
      'stream_watch_progress_position_nonneg_check',
      sql`${t.positionSeconds} IS NULL OR ${t.positionSeconds} >= 0`,
    ),
    check(
      'stream_watch_progress_max_position_nonneg_check',
      sql`${t.maxPositionSeconds} IS NULL OR ${t.maxPositionSeconds} >= 0`,
    ),
    check(
      'stream_watch_progress_duration_positive_check',
      sql`${t.durationSeconds} IS NULL OR ${t.durationSeconds} > 0`,
    ),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Music catalog (M9)
// ─────────────────────────────────────────────────────────────────────────────
// Single source of truth for music. /music BGM picker reads approved
// performances; /songs catalog reads everything; admin reviews via
// /admin/music/review. The classifier in apps/worker/src/cli/seed-music.ts
// seeds `performance` rows in the 'pending' review state from existing
// `stream` archives.
//
// History: an earlier M8 iteration used a separate `music_track` table for
// the BGM picker. Migration 0013 dropped it and repointed
// `user_music_preference` at `performance`.

export type SongType = 'cover' | 'original' | 'group_release';
export type PerformanceType = 'cover_video' | 'mv' | 'original' | 'studio_release';

export const song = pgTable(
  'song',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    canonicalTitle: text('canonical_title').notNull(),
    romanizedTitle: text('romanized_title'),
    /** NULL when the VSpo member IS the original artist (use isVspoOriginal). */
    originalArtist: text('original_artist'),
    songType: text('song_type').$type<SongType>().notNull(),
    releaseYear: integer('release_year'),
    /** ISO 639-1 / BCP-47 short tag: 'ja', 'en', 'zh', ... */
    language: text('language'),
    isVspoOriginal: boolean('is_vspo_original').notNull().default(false),
    /** External provider IDs (Spotify, ISRC, MusicBrainz). Schema is open. */
    externalIds: jsonb('external_ids')
      .$type<{ spotify?: string; isrc?: string; mb_recording_id?: string }>()
      .notNull()
      .default({}),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('song_title_trgm_idx').using('gin', sql`${t.canonicalTitle} gin_trgm_ops`),
    index('song_type_idx').on(t.songType),
    index('song_vspo_original_idx').on(t.createdAt).where(sql`is_vspo_original = true`),
    check(
      'song_type_check',
      sql`${t.songType} IN ('cover', 'original', 'group_release')`,
    ),
    check(
      'song_release_year_check',
      sql`${t.releaseYear} IS NULL OR (${t.releaseYear} BETWEEN 1900 AND 2100)`,
    ),
  ],
);

export const performance = pgTable(
  'performance',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    /** Nullable: classifier emits pending rows before a song is resolved. */
    songId: uuid('song_id').references(() => song.id, { onDelete: 'set null' }),
    primaryChannelId: uuid('primary_channel_id')
      .notNull()
      .references(() => channel.id, { onDelete: 'cascade' }),
    platform: platformEnum('platform').notNull(),
    platformVideoId: text('platform_video_id').notNull(),
    performanceType: text('performance_type').$type<PerformanceType>().notNull(),
    /** Exact upload title — kept for search after song normalization. */
    titleRaw: text('title_raw').notNull(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    durationSeconds: integer('duration_seconds'),
    thumbnailUrl: text('thumbnail_url'),
    /** True when first broadcast as livestream / premiere. */
    isArchivedStream: boolean('is_archived_stream').notNull().default(false),
    sourceStreamId: uuid('source_stream_id').references(() => stream.id, {
      onDelete: 'set null',
    }),
    isActive: boolean('is_active').notNull().default(true),
    reviewStatus: reviewStatusEnum('review_status').notNull().default('pending'),
    /** 0..1 confidence from the classifier; NULL for manual entries. */
    classifierScore: real('classifier_score'),
    classifierReason: text('classifier_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('performance_platform_video_unique').on(t.platform, t.platformVideoId),
    index('performance_song_idx').on(t.songId),
    index('performance_primary_channel_idx').on(t.primaryChannelId),
    index('performance_released_idx')
      .on(sql`released_at DESC NULLS LAST`)
      .where(sql`is_active = true AND review_status = 'approved'`),
    index('performance_pending_idx')
      .on(sql`created_at DESC`)
      .where(sql`review_status = 'pending'`),
    index('performance_title_trgm_idx').using('gin', sql`${t.titleRaw} gin_trgm_ops`),
    check(
      'performance_type_check',
      sql`${t.performanceType} IN ('cover_video', 'mv', 'original', 'studio_release')`,
    ),
    check(
      'performance_score_check',
      sql`${t.classifierScore} IS NULL OR (${t.classifierScore} BETWEEN 0 AND 1)`,
    ),
  ],
);

export const performancePerformer = pgTable(
  'performance_performer',
  {
    performanceId: uuid('performance_id')
      .notNull()
      .references(() => performance.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('vocalist'),
  },
  (t) => [
    primaryKey({ columns: [t.performanceId, t.channelId, t.role] }),
    index('performance_performer_channel_idx').on(t.channelId),
  ],
);

export const songTag = pgTable(
  'song_tag',
  {
    songId: uuid('song_id')
      .notNull()
      .references(() => song.id, { onDelete: 'cascade' }),
    tag: text('tag').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.songId, t.tag] }),
    index('song_tag_tag_idx').on(t.tag),
  ],
);

// One row per user. Tracks which approved performance is set as their
// sidebar BGM, whether autoplay is currently enabled, and the last resume
// position. ON DELETE SET NULL so removing a performance from the catalog
// leaves the autoplay preference intact — they'll just see the empty player
// and pick again.
export const userMusicPreference = pgTable(
  'user_music_preference',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => userProfile.id, { onDelete: 'cascade' }),
    performanceId: uuid('performance_id').references(() => performance.id, {
      onDelete: 'set null',
    }),
    autoplayEnabled: boolean('autoplay_enabled').notNull().default(false),
    volume: integer('volume').notNull().default(60),
    resumePositionSeconds: integer('resume_position_seconds').notNull().default(0),
    resumeUpdatedAt: timestamp('resume_updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('user_music_preference_performance_idx').on(t.performanceId),
    check('user_music_preference_volume_check', sql`${t.volume} >= 0 AND ${t.volume} <= 100`),
    check(
      'user_music_preference_resume_position_check',
      sql`${t.resumePositionSeconds} >= 0 AND ${t.resumePositionSeconds} <= 43200`,
    ),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// User playlists
// ─────────────────────────────────────────────────────────────────────────────

export type UserPlaylistType = 'stream' | 'music' | 'clip';
export type UserPlaylistRepeatMode = 'off' | 'all' | 'one';
export type UserPlaylistVisibility = 'private' | 'unlisted';
export type UserPlaylistImportSource = 'manual' | 'tsubaki_share' | 'json' | 'youtube';

export const userPlaylist = pgTable(
  'user_playlist',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => userProfile.id, { onDelete: 'cascade' }),
    playlistType: text('playlist_type').$type<UserPlaylistType>().notNull(),
    name: text('name').notNull(),
    description: text('description'),
    visibility: text('visibility').$type<UserPlaylistVisibility>().notNull().default('private'),
    shareToken: text('share_token'),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    importSource: text('import_source').$type<UserPlaylistImportSource>().notNull().default('manual'),
    displayOrder: integer('display_order').notNull().default(0),
    repeatMode: text('repeat_mode').$type<UserPlaylistRepeatMode>().notNull().default('all'),
    shuffleEnabled: boolean('shuffle_enabled').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('user_playlist_user_type_order_idx').on(t.userId, t.playlistType, t.displayOrder),
    uniqueIndex('user_playlist_user_type_name_unique').on(t.userId, t.playlistType, t.name),
    uniqueIndex('user_playlist_share_token_unique')
      .on(t.shareToken)
      .where(sql`${t.shareToken} IS NOT NULL`),
    check('user_playlist_type_check', sql`${t.playlistType} IN ('stream', 'music', 'clip')`),
    check('user_playlist_visibility_check', sql`${t.visibility} IN ('private', 'unlisted')`),
    check('user_playlist_import_source_check', sql`${t.importSource} IN ('manual', 'tsubaki_share', 'json', 'youtube')`),
    check('user_playlist_repeat_mode_check', sql`${t.repeatMode} IN ('off', 'all', 'one')`),
  ],
);

export const userPlaylistItem = pgTable(
  'user_playlist_item',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    playlistId: uuid('playlist_id')
      .notNull()
      .references(() => userPlaylist.id, { onDelete: 'cascade' }),
    streamId: uuid('stream_id').references(() => stream.id, { onDelete: 'cascade' }),
    performanceId: uuid('performance_id').references(() => performance.id, { onDelete: 'cascade' }),
    /** Third target kind, added in 0032. See the three-way XOR check below. */
    clipVideoId: uuid('clip_video_id').references(() => clipVideo.id, { onDelete: 'cascade' }),
    displayOrder: integer('display_order').notNull().default(0),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('user_playlist_item_playlist_order_idx').on(t.playlistId, t.displayOrder),
    uniqueIndex('user_playlist_item_stream_unique')
      .on(t.playlistId, t.streamId)
      .where(sql`${t.streamId} IS NOT NULL`),
    uniqueIndex('user_playlist_item_performance_unique')
      .on(t.playlistId, t.performanceId)
      .where(sql`${t.performanceId} IS NOT NULL`),
    uniqueIndex('user_playlist_item_clip_unique')
      .on(t.playlistId, t.clipVideoId)
      .where(sql`${t.clipVideoId} IS NOT NULL`),
    // Exactly one target. Was a two-way XOR spelled out longhand; the count
    // form scales to the third column without becoming unreadable.
    check(
      'user_playlist_item_target_check',
      sql`(${t.streamId} IS NOT NULL)::int + (${t.performanceId} IS NOT NULL)::int + (${t.clipVideoId} IS NOT NULL)::int = 1`,
    ),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Listening history (F8)
// ─────────────────────────────────────────────────────────────────────────────
//
// One row per play start. Surfaces on /playlist as "Recently played" and lets
// the user retrace what they listened to across devices.
//
// The signed-in writer requires a profile; cascade deletion prevents an
// in-flight history request from recreating orphaned account data. Catalog
// song_id / performance_id remain nullable so we can record uncatalogued plays
// (LocalMusicPlayer trackKey of "<videoId>+<startSec>") without forcing a
// catalog match first. `track_key` carries the raw identifier in that case.
//
// Dedup: the recording side debounces in `recordPlay` rather than enforcing
// a unique constraint at the DB level. A constraint here would either need
// `generated` columns (Drizzle-kit support varies) or would block legitimate
// re-listens just outside the window. A debounce is simpler, lives next to
// the call-site, and lets us tune the window without a migration.
export const listeningEvent = pgTable(
  'listening_event',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').notNull().references(() => userProfile.id, { onDelete: 'cascade' }),
    songId: uuid('song_id'),
    performanceId: uuid('performance_id'),
    trackKey: text('track_key'),
    playedAt: timestamp('played_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    durationMs: integer('duration_ms'),
  },
  (t) => [
    index('listening_event_user_played_idx').on(t.userId, sql`played_at DESC`),
    index('listening_event_user_performance_idx').on(t.userId, t.performanceId),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Channel-owned playlists (snapshot of YouTube playlists curated by the streamer)
// ─────────────────────────────────────────────────────────────────────────────
// Refreshed periodically by apps/worker/src/cli/refresh-channel-playlists.ts.
// Self-sufficient items: not every entry matches a row in `stream` (covers,
// shorts, VOD uploads), so each item carries its own title + thumbnail. The
// optional `stream_id` link is populated when we've already ingested the
// corresponding livestream archive.

export const channelPlaylist = pgTable(
  'channel_playlist',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id, { onDelete: 'cascade' }),
    platform: platformEnum('platform').notNull(),
    platformPlaylistId: text('platform_playlist_id').notNull(),
    title: text('title').notNull(),
    description: text('description'),
    thumbnailUrl: text('thumbnail_url'),
    itemCount: integer('item_count').notNull().default(0),
    /** Admin escape hatch: hide a playlist without deleting its items. */
    isHidden: boolean('is_hidden').notNull().default(false),
    refreshedAt: timestamp('refreshed_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('channel_playlist_platform_unique').on(t.platform, t.platformPlaylistId),
    index('channel_playlist_channel_idx')
      .on(t.channelId, sql`refreshed_at DESC`)
      .where(sql`is_hidden = false`),
  ],
);

export const channelPlaylistItem = pgTable(
  'channel_playlist_item',
  {
    playlistId: uuid('playlist_id')
      .notNull()
      .references(() => channelPlaylist.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    platformVideoId: text('platform_video_id').notNull(),
    title: text('title'),
    thumbnailUrl: text('thumbnail_url'),
    /** Populated when the YT video ID matches an existing stream row. */
    streamId: uuid('stream_id').references(() => stream.id, { onDelete: 'set null' }),
  },
  (t) => [
    primaryKey({ columns: [t.playlistId, t.position] }),
    index('channel_playlist_item_video_idx').on(t.platformVideoId),
    index('channel_playlist_item_stream_idx')
      .on(t.streamId)
      .where(sql`stream_id IS NOT NULL`),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Clips (切り抜き)
// ─────────────────────────────────────────────────────────────────────────────
// Licensed clip channels and the clips they publish, attributed back to the
// source stream. See migration 0032_clips.sql and
// docs/spec-clips-tab-2026-07-25.md for the full rationale.
//
// Kept separate from `channel` / `channel_platform_link` on purpose: those
// drive the talent roster, /channels, favourites, stream feeds and the poll
// loop, and ~200 clipper rows would leak into all of them. This mirrors the
// `external_streamer` review-queue pattern instead.

/** UI-filterable clip languages. Extends the web app's `Locale` union with ko/other. */
export type ClipLanguage = 'zh-Hant' | 'zh-Hans' | 'en' | 'ja' | 'ko' | 'other';
export type ClipLanguageSource = 'metadata' | 'model' | 'heuristic' | 'manual';
export type ClipAttributionMethod = 'description-link' | 'manual' | 'unresolved';
export type ClipVideoStatus = 'visible' | 'hidden' | 'pending';
/**
 * How the clip's source time window was derived.
 *  - 'description-ts': mined from the clipper's own description at ingest —
 *    a `t=` param on the source URL and/or timestamp marks (zero quota).
 *  - 'caption-align': caption 5-gram alignment against the source stream,
 *    written by the manual backfill tooling, never by ingest.
 */
export type ClipSpanMethod = 'description-ts' | 'caption-align';

export const clipChannel = pgTable(
  'clip_channel',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    platform: platformEnum('platform').notNull().default('youtube'),
    platformChannelId: text('platform_channel_id').notNull(),
    platformHandle: text('platform_handle'),
    displayName: text('display_name'),
    avatarUrl: text('avatar_url'),
    description: text('description'),
    /**
     * Most recently observed 許諾番号 and the agency pattern that matched.
     * No agency publishes the format, so the registry in
     * apps/worker/src/lib/clip-license.ts is derived empirically.
     */
    licenseNumber: text('license_number'),
    licenseAgency: text('license_agency'),
    /** Last time a compliant upload was seen. Goes stale when a licence lapses. */
    licenseVerifiedAt: timestamp('license_verified_at', { withTimezone: true }),
    /**
     * Authoritative language for the UI filter. Clip channels are effectively
     * monolingual, so this recomputable vote outranks noisy per-video metadata.
     */
    language: text('language').$type<ClipLanguage>(),
    languageSource: text('language_source').$type<ClipLanguageSource>(),
    languageConfidence: real('language_confidence'),
    languageClassifierVersion: text('language_classifier_version'),
    reviewStatus: reviewStatusEnum('review_status').notNull().default('pending'),
    /** Cached at approval so the poll skips its channels.list hop (1 unit/poll/channel). */
    uploadsPlaylistId: text('uploads_playlist_id'),
    lastUploadAt: timestamp('last_upload_at', { withTimezone: true }),
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
    /**
     * WebSub lease, same two-column protocol as channelPlatformLink:
     * `attemptedAt` is written by the renewer on every POST it sends,
     * `expiresAt` ONLY by the callback's verified GET. Keeping them apart is
     * what stops the renewer believing a lease the hub never granted.
     */
    websubExpiresAt: timestamp('websub_expires_at', { withTimezone: true }),
    websubSubscribeAttemptedAt: timestamp('websub_subscribe_attempted_at', {
      withTimezone: true,
    }),
    /**
     * Sweep cursor for the 30-minute RSS pass. No etag/last-modified sibling:
     * YouTube's feed sends neither validator (only `max-age=900`), so
     * conditional GET is impossible — see apps/worker/src/lib/clip-rss.ts.
     */
    lastRssPolledAt: timestamp('last_rss_polled_at', { withTimezone: true }),
    discoveredVia: text('discovered_via'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Plain, not lower(): YouTube channel ids are case-sensitive base64url.
    // Matches channel_platform_link's own unique. lower() is used only for
    // the handle, where case genuinely doesn't identify.
    uniqueIndex('clip_channel_platform_id_unique').on(t.platform, t.platformChannelId),
    uniqueIndex('clip_channel_handle_unique')
      .on(t.platform, sql`lower(${t.platformHandle})`)
      .where(sql`${t.platformHandle} IS NOT NULL`),
    index('clip_channel_review_idx').on(t.reviewStatus, sql`created_at DESC`),
    index('clip_channel_poll_idx')
      .on(sql`last_polled_at NULLS FIRST`)
      .where(sql`review_status = 'approved'`),
    index('clip_channel_rss_sweep_idx')
      .on(sql`last_rss_polled_at NULLS FIRST`)
      .where(sql`review_status = 'approved'`),
    index('clip_channel_websub_idx')
      .on(sql`websub_expires_at NULLS FIRST`)
      .where(sql`review_status = 'approved'`),
    check(
      'clip_channel_language_check',
      sql`${t.language} IS NULL OR ${t.language} IN ('zh-Hant', 'zh-Hans', 'en', 'ja', 'ko', 'other')`,
    ),
    check(
      'clip_channel_language_source_check',
      sql`${t.languageSource} IS NULL OR ${t.languageSource} IN ('metadata', 'model', 'heuristic', 'manual')`,
    ),
    check(
      'clip_channel_language_confidence_check',
      sql`${t.languageConfidence} IS NULL OR (${t.languageConfidence} >= 0 AND ${t.languageConfidence} <= 1)`,
    ),
    check(
      'clip_channel_discovered_via_check',
      sql`${t.discoveredVia} IS NULL OR ${t.discoveredVia} IN ('search', 'manual', 'description-link')`,
    ),
  ],
);

export const clipVideo = pgTable(
  'clip_video',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    clipChannelId: uuid('clip_channel_id')
      .notNull()
      .references(() => clipChannel.id, { onDelete: 'cascade' }),
    platform: platformEnum('platform').notNull().default('youtube'),
    platformVideoId: text('platform_video_id').notNull(),
    title: text('title').notNull(),
    description: text('description'),
    thumbnailUrl: text('thumbnail_url'),
    durationSeconds: integer('duration_seconds'),
    /**
     * Many 切り抜き channels are Shorts-first. There's no API flag for it —
     * this is the ≤60s duration heuristic. Drives the 9:16 card treatment
     * and the Shorts on/off filter.
     */
    isShort: boolean('is_short').notNull().default(false),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    /**
     * Lifetime views from `videos.list?part=statistics`.
     *
     * NULL is meaningful and must survive: it covers both "never fetched yet"
     * and "the uploader hid the counter". Cards omit the segment in that case
     * rather than rendering a 0 that isn't true. bigint because the column
     * outlives int4 — the most-viewed video on YouTube is past 2^32.
     */
    viewCount: bigint('view_count', { mode: 'number' }),
    /**
     * When `view_count` was last read. Drives the refresh sweep's
     * least-recently-refreshed ordering, and lets the UI reason about how
     * stale a number is. Bumped on every successful read even when the count
     * itself didn't move, or the sweep would re-pick the same dormant rows
     * forever.
     */
    viewCountUpdatedAt: timestamp('view_count_updated_at', { withTimezone: true }),
    /** Legacy effective value; public readers ignore it in favour of the channel vote. */
    language: text('language').$type<ClipLanguage>(),
    /** Raw YouTube BCP-47 tag for title and description. */
    metadataLanguage: text('metadata_language'),
    /** Raw YouTube BCP-47 tag for the default spoken-audio track. */
    audioLanguage: text('audio_language'),
    /** Auditable prediction, including weak evidence not promoted above. */
    detectedLanguage: text('detected_language').$type<ClipLanguage>(),
    detectedLanguageSource: text('detected_language_source').$type<ClipLanguageSource>(),
    languageConfidence: real('language_confidence'),
    languageClassifierVersion: text('language_classifier_version'),
    /**
     * set null, not cascade: losing the source stream row must not delete a
     * clip that users may have favourited or added to a playlist.
     */
    sourceStreamId: uuid('source_stream_id').references(() => stream.id, {
      onDelete: 'set null',
    }),
    /** Kept even with no stream row — clips often reference pre-archive streams. */
    sourcePlatformVideoId: text('source_platform_video_id'),
    /** Source platform is independent of the clip upload platform. */
    sourcePlatform: platformEnum('source_platform').notNull().default('youtube'),
    /** Denormalised host talent, for cheap channel-scoped reads. */
    sourceChannelId: uuid('source_channel_id').references(() => channel.id, {
      onDelete: 'set null',
    }),
    licenseNumber: text('license_number'),
    attributionMethod: text('attribution_method')
      .$type<ClipAttributionMethod>()
      .notNull()
      .default('unresolved'),
    /**
     * The window of the SOURCE stream this clip covers, in seconds from the
     * stream's start. Attribution says which stream a clip came from; these
     * say which minutes — so "which parts of stream X are already clipped,
     * per language" is a single SQL query instead of a per-use caption
     * re-alignment. Nullable: most rows can't be derived cheaply, and NULL
     * means "unknown", never "nothing".
     *
     * End may be NULL while start is set (a `t=` link with no clip duration
     * to project forward). For compilation clips the pair spans min..max of
     * the mined marks — the union hull, not a claim of continuous coverage.
     */
    sourceStartSeconds: integer('source_start_seconds'),
    sourceEndSeconds: integer('source_end_seconds'),
    spanMethod: text('span_method').$type<ClipSpanMethod>(),
    /**
     * 0..1. description-ts spans are the clipper's own claim (high for a
     * `t=` deep-link, lower for bare timestamp marks); caption-align spans
     * carry the aligner's vote share.
     */
    spanConfidence: real('span_confidence'),
    status: text('status').$type<ClipVideoStatus>().notNull().default('visible'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('clip_video_platform_video_unique').on(t.platform, t.platformVideoId),
    // The global /clips feed. Without this every other index is prefixed by a
    // source/channel column and the feed query has nothing to use.
    index('clip_video_feed_idx')
      .on(sql`published_at DESC`, sql`id DESC`)
      .where(sql`status = 'visible'`),
    index('clip_video_source_stream_idx')
      .on(t.sourceStreamId, sql`published_at DESC`)
      .where(sql`status = 'visible' AND source_stream_id IS NOT NULL`),
    index('clip_video_channel_idx').on(t.clipChannelId, sql`published_at DESC`),
    // Re-attribution sweep: clips whose source stream arrived after the clip.
    index('clip_video_unresolved_idx')
      .on(t.sourcePlatformVideoId)
      .where(sql`source_stream_id IS NULL AND source_platform_video_id IS NOT NULL`),
    // The view-count sweep's batch query: least-recently-refreshed first, so
    // never-fetched rows (NULL) are drained before anything is re-read. Partial
    // on 'visible' because hidden clips are never rendered and refreshing them
    // would spend quota on rows no viewer can reach.
    //
    // published_at is part of the KEY, not decoration. On the first rollout
    // every row's view_count_updated_at is NULL, so the leading column cannot
    // order them at all and the backfill would fill the corpus in random
    // physical order — the front page of /clips would sit half-populated for
    // most of a day. Newest-first inside the NULL group drains exactly the
    // clips people are looking at first, and covering both keys here keeps
    // that ordering an index scan rather than a 34k-row sort.
    index('clip_video_view_refresh_idx')
      .on(sql`view_count_updated_at ASC NULLS FIRST`, sql`published_at DESC`)
      .where(sql`status = 'visible'`),
    check(
      'clip_video_language_check',
      sql`${t.language} IS NULL OR ${t.language} IN ('zh-Hant', 'zh-Hans', 'en', 'ja', 'ko', 'other')`,
    ),
    check(
      'clip_video_detected_language_check',
      sql`${t.detectedLanguage} IS NULL OR ${t.detectedLanguage} IN ('zh-Hant', 'zh-Hans', 'en', 'ja', 'ko', 'other')`,
    ),
    check(
      'clip_video_detected_language_source_check',
      sql`${t.detectedLanguageSource} IS NULL OR ${t.detectedLanguageSource} IN ('metadata', 'model', 'heuristic', 'manual')`,
    ),
    check(
      'clip_video_language_confidence_check',
      sql`${t.languageConfidence} IS NULL OR (${t.languageConfidence} >= 0 AND ${t.languageConfidence} <= 1)`,
    ),
    check(
      'clip_video_attribution_check',
      sql`${t.attributionMethod} IN ('description-link', 'manual', 'unresolved')`,
    ),
    check('clip_video_status_check', sql`${t.status} IN ('visible', 'hidden', 'pending')`),
    check(
      'clip_video_duration_check',
      sql`${t.durationSeconds} IS NULL OR ${t.durationSeconds} >= 0`,
    ),
    check('clip_video_view_count_check', sql`${t.viewCount} IS NULL OR ${t.viewCount} >= 0`),
  ],
);

/**
 * Which roster talents appear in a clip — the source stream's host plus its
 * approved collaborators.
 *
 * Without this table a clip of talent A guesting on talent B's stream has
 * `sourceChannelId = B` and would never surface on A's channel tab.
 * `publishedAt` is denormalised so the per-talent tab sorts without joining
 * back to clip_video.
 */
export const clipVideoTalent = pgTable(
  'clip_video_talent',
  {
    clipVideoId: uuid('clip_video_id')
      .notNull()
      .references(() => clipVideo.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id, { onDelete: 'cascade' }),
    /** true for the source stream's own channel, false for collaborators. */
    isPrimary: boolean('is_primary').notNull().default(false),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.clipVideoId, t.channelId] }),
    index('clip_video_talent_channel_idx').on(t.channelId, sql`published_at DESC`),
  ],
);

export const userClipFavorite = pgTable(
  'user_clip_favorite',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => userProfile.id, { onDelete: 'cascade' }),
    clipVideoId: uuid('clip_video_id')
      .notNull()
      .references(() => clipVideo.id, { onDelete: 'cascade' }),
    displayOrder: integer('display_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('user_clip_favorite_unique').on(t.userId, t.clipVideoId),
    index('user_clip_favorite_order_idx').on(t.userId, t.displayOrder),
  ],
);

/** Hide one specific clip for one user. */
export const userClipBlock = pgTable(
  'user_clip_block',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => userProfile.id, { onDelete: 'cascade' }),
    clipVideoId: uuid('clip_video_id')
      .notNull()
      .references(() => clipVideo.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('user_clip_block_unique').on(t.userId, t.clipVideoId)],
);

/** Hide an entire clipper channel for one user. */
export const userClipChannelBlock = pgTable(
  'user_clip_channel_block',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => userProfile.id, { onDelete: 'cascade' }),
    clipChannelId: uuid('clip_channel_id')
      .notNull()
      .references(() => clipChannel.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('user_clip_channel_block_unique').on(t.userId, t.clipChannelId)],
);

// ─────────────────────────────────────────────────────────────────────────────
// Type exports
// ─────────────────────────────────────────────────────────────────────────────

export type Channel = typeof channel.$inferSelect;
export type Stream = typeof stream.$inferSelect;
export type NewChatEvent = typeof chatEvent.$inferInsert;
export type Song = typeof song.$inferSelect;
export type Performance = typeof performance.$inferSelect;
export type Platform = (typeof platformEnum.enumValues)[number];
export type StreamStatus = (typeof streamStatusEnum.enumValues)[number];

// ─────────────────────────────────────────────────────────────────────────────
// Worker job scheduling
// ─────────────────────────────────────────────────────────────────────────────
//
// Durable schedule markers for the daemon's daily jobs. The Render free-tier
// container restarts ~4×/day, so process uptime can't carry a 24h timer — the
// daemon polls this table instead and claims a slot atomically. See
// apps/worker/src/lib/durable-schedule.ts and migration 0037.

export type WorkerJobStatus = 'running' | 'ok' | 'failed';

/**
 * What happened, not what the stream did: 'live' announces a stream that just
 * started, 'scheduled' announces a newly-created upcoming slot. Deliberately
 * not reusing StreamStatus — 'ended' is a transition we never announce, and
 * future kinds (a roster member appearing in another member's chat) will have
 * no StreamStatus counterpart at all.
 */
export type NotificationKind = 'live' | 'scheduled';

/** Terminal state of an outbox row. See migrations/0042_notification_outbox.sql. */
export type NotificationOutcome = 'sent' | 'skipped_stale' | 'skipped_hidden' | 'failed';

/** Private singleton admission counter for stale YouTube live-collaborator scans. */
export const youtubeLiveRefreshBudget = pgTable('youtube_live_refresh_budget', {
  id: boolean('id').primaryKey().default(true),
  usageDate: date('usage_date').notNull(),
  unitsReserved: integer('units_reserved').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('youtube_live_refresh_budget_id_check', sql`${t.id}`),
  check('youtube_live_refresh_budget_units_reserved_check', sql`${t.unitsReserved} BETWEEN 0 AND 5000`),
]);

/** Request-driven known-video checks, with one row reused each Pacific day. */
export const watchYoutubeStatusBudget = pgTable('watch_youtube_status_budget', {
  id: boolean('id').primaryKey().default(true),
  usageDate: date('usage_date').notNull(),
  unitsReserved: integer('units_reserved').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('watch_youtube_status_budget_id_check', sql`${t.id}`),
  check('watch_youtube_status_budget_units_reserved_check', sql`${t.unitsReserved} BETWEEN 0 AND 1500`),
]);

export const workerJobRun = pgTable('worker_job_run', {
  jobName: text('job_name').primaryKey(),
  slotAt: timestamp('slot_at', { withTimezone: true }).notNull(),
  lastStartedAt: timestamp('last_started_at', { withTimezone: true }).notNull(),
  lastFinishedAt: timestamp('last_finished_at', { withTimezone: true }),
  lastStatus: text('last_status').$type<WorkerJobStatus>().notNull(),
  lastError: text('last_error'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ─────────────────────────────────────────────────────────────────────────────
// Classifier guards (migration 0033_classify_guard_persistence)
//
// The worker reads and writes these through raw SQL (classify-block-cache.ts,
// model-exhaustion.ts probe them with to_regclass so a database without them
// degrades to in-memory guards). Declared here for schema ↔ migrations parity
// (src/migrations-parity.test.ts).
// ─────────────────────────────────────────────────────────────────────────────

/** A (stream, model) pair the LLM refused (safety filter); a lease, not a tombstone. */
export const streamClassifyBlock = pgTable(
  'stream_classify_block',
  {
    streamId: uuid('stream_id').notNull().references(() => stream.id, { onDelete: 'cascade' }),
    model: text('model').notNull(),
    reason: text('reason').notNull(),
    blockedAt: timestamp('blocked_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.streamId, t.model] }),
    index('stream_classify_block_expires_at_idx').on(t.expiresAt),
  ],
);

/** One row per (model, Pacific quota day) after a confirmed daily provider 429. */
export const llmModelExhaustion = pgTable(
  'llm_model_exhaustion',
  {
    model: text('model').notNull(),
    day: date('day').notNull(),
    resetAt: timestamp('reset_at', { withTimezone: true }).notNull(),
    markedAt: timestamp('marked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.model, t.day] })],
);

// ─────────────────────────────────────────────────────────────────────────────
// CR Cup Apex #11 winner predictions (migration 0106_cr_cup_prediction)
//
// Retired, private tables. The web prediction poll that read and wrote them
// (raw SQL and the `cast_cr_cup_prediction` function) was removed with the
// campaign code in PR #1675; nothing uses these declarations. They stay for
// schema ↔ migrations parity (src/migrations-parity.test.ts) while migration
// 0106 still creates the tables.
// ─────────────────────────────────────────────────────────────────────────────

/** One row per scope: the voting window, lifetime admissions and the per-network daily cap. */
export const crCupPredictionPoll = pgTable('cr_cup_prediction_poll', {
  scope: text('scope').primaryKey(),
  opensAt: timestamp('opens_at', { withTimezone: true }).notNull(),
  locksAt: timestamp('locks_at', { withTimezone: true }).notNull(),
  admitted: integer('admitted').notNull().default(0),
  networkDailyCap: smallint('network_daily_cap').notNull().default(10),
});

/** A browser's pick. `voter` is a server-minted cookie id, not an account. */
export const crCupPredictionVote = pgTable(
  'cr_cup_prediction_vote',
  {
    scope: text('scope').notNull().references(() => crCupPredictionPoll.scope),
    voter: uuid('voter').notNull(),
    team: smallint('team').notNull(),
    saves: smallint('saves').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.voter] })],
);

/** New browsers admitted from one network (a keyed hash, never an address) on one JST day. */
export const crCupPredictionNetwork = pgTable(
  'cr_cup_prediction_network',
  {
    scope: text('scope').notNull().references(() => crCupPredictionPoll.scope),
    network: text('network').notNull(),
    day: date('day').notNull(),
    admitted: smallint('admitted').notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.network, t.day] })],
);
