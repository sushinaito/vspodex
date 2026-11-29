/**
 * Read-side queries for the watch-page "Chat highlights" panel.
 *
 * Three slices of data come out of one round trip:
 *
 *   1. chat_ingest_state — per-stream rollup (msg count, unique chatters,
 *      peak msg/min, SC totals per currency). NULL when we never ingested
 *      chat for this stream.
 *   2. roster appearances — DISTINCT channels (other than the host) that
 *      commented in chat, with their first-seen timestamp + event count.
 *      Drives the "Members in chat" chip row.
 *   3. notable events — capped chronological list of chat_event rows for
 *      the timeline. Joined to `channel` for the chip identity when the
 *      author matches our roster.
 *
 * Returns null when the stream has no chat_ingest_state row (so the watch
 * page hides the panel entirely rather than rendering an empty shell).
 */
import {
  getDb,
  channel,
  chatEvent,
  chatIngestState,
  desc,
  eq,
  sql,
  type ChatEventType,
} from '@tsukimi/db';

// The shared types and formatters live in `./highlights-shared`, which does
// not import @tsukimi/db — client components (e.g. the chat-highlights panel)
// import them from there directly so the DB package and its Node-only
// `postgres` transitive never reach the client bundle.
import {
  TIMELINE_LIMIT,
  type ChatHighlights,
  type MonitorSeries,
} from './highlights-shared';
import { compactMessageRuns, compactStickerUrl } from './message-runs';
import { webQuotaSavingsEnabled } from '@/lib/quota-savings';
import { readPublicData } from '@/lib/cache/public-read-cache';
import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1ChatReadStore} from './d1-read-store';

/**
 * Paid timeline types. Shared by the highlight bundle's whole-stream paid
 * count and the monitor chart's SC buckets so the two can never disagree
 * about which rows count as "paid".
 */
const PAID_EVENT_TYPES_SQL = sql.raw(
  `('superchat', 'super_sticker', 'pinned')`,
);

/**
 * Returns the full highlight bundle for a stream, or null when no chat
 * ingest has run. The three queries run sequentially against the same
 * pooled connection — total round-trip is ~3 hops; pgbouncer transaction
 * mode means no prepared-statement reuse, so batching via Promise.all
 * wouldn't help and could even contend.
 *
 * Returns null on ANY query error (including "table does not exist", which
 * can happen if this code lands in staging before migration 0022 applies).
 * Crashing the watch page is worse than silently hiding the panel.
 */
export async function getStreamChatHighlights(
  streamId: string,
): Promise<ChatHighlights | null> {
  try {
    return await readPublicData('highlights', [streamId], () => fetchChatHighlights(streamId));
  } catch (err) {
    // Common case during a partial rollout: migration 0022 hasn't been
    // applied yet, so chat_ingest_state / chat_event don't exist. Postgres
    // surfaces this as `42P01` (undefined_table). Log once and return null
    // so the page still renders; once the migration lands, the panel
    // populates automatically on the next request.
    console.warn('chat highlights: query failed; hiding panel', {
      streamId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function fetchChatHighlights(
  streamId: string,
): Promise<ChatHighlights | null> {
  // Timestamp the oldest read, not the completion/render of a possibly slow
  // bundle. A future cache must retain this value with the successful payload.
  const fetchedAtMs = webQuotaSavingsEnabled() ? Date.now() : undefined;
  const native=getNativeWebStore(createD1ChatReadStore);
  const dbi = native ? undefined : getDb();

  // 1. State row. Bail early if absent — we have no chat ingest for this stream.
  const stateRows = native ? await native.state(streamId) : await dbi!
    .select({
      status: chatIngestState.status,
      mode: chatIngestState.mode,
      totalMessagesSeen: chatIngestState.totalMessagesSeen,
      uniqueChattersSeen: chatIngestState.uniqueChattersSeen,
      peakMessagesPerMinute: chatIngestState.peakMessagesPerMinute,
      // scTotalsByCurrency deliberately NOT selected — it's a per-session
      // aggregate that resets on every ingest restart. See 1b below.
      eventsPersisted: chatIngestState.eventsPersisted,
      // Whole-stream paid-row count, same population as the monitor chart's
      // SC buckets (PAID_EVENT_TYPES_SQL). Inlined as a correlated subquery
      // so it rides the state round-trip instead of adding a hop. The
      // timeline below is capped to the latest TIMELINE_LIMIT rows, so the
      // client's truncation heuristic compares the chart against THIS, not
      // against the timeline's paid rows.
      paidEventCount: sql<number>`(
        SELECT COUNT(*)::int FROM chat_event
        WHERE chat_event.stream_id = ${streamId}
          AND chat_event.event_type IN ${PAID_EVENT_TYPES_SQL}
      )`,
    })
    .from(chatIngestState)
    .where(eq(chatIngestState.streamId, streamId))
    .limit(1);
  if (stateRows.length === 0) return null;
  const stateRow = stateRows[0];
  if (!stateRow) return null;

  // 1b. SC totals, summed from the durable `chat_event` rows rather than
  // read off `chat_ingest_state.sc_totals_by_currency`.
  //
  // The aggregate column is PER-SESSION: `markStateActive` resets it to `{}`
  // every time an ingest session starts, and a session restarts whenever the
  // worker redeploys or the pool resubscribes mid-stream. `chat_event` rows,
  // by contrast, accumulate across sessions (idempotent on
  // (stream_id, action_id)). So on any stream whose ingest was interrupted the
  // aggregate under-reports — verified 2026-07-30 against prod, where the
  // panel showed ¥2,296 on a stream whose rows summed to ¥5,096, and where
  // whole currencies were missing entirely (AUD 0 vs 3, SEK 0 vs 100).
  //
  // Summing the rows is authoritative for exactly the events we display, so
  // the money strip can no longer disagree with the SC list beneath it.
  const scTotalRows = native ? await native.totals(streamId) : await dbi!.execute<{
    currency: string;
    total_micros: string | number;
  }>(sql`
    SELECT currency, SUM(amount_micros)::bigint AS total_micros
    FROM chat_event
    WHERE stream_id = ${streamId}
      AND event_type IN ('superchat', 'super_sticker')
      AND amount_micros IS NOT NULL
      AND currency IS NOT NULL
    GROUP BY currency
  `);
  // SUM() over bigint yields numeric, which postgres.js hands back as a
  // STRING — coerce, or the panel's `.filter(([, m]) => m > 0)` compares a
  // string and the sort puts "9" above "10000".
  const scTotalsByCurrency: Record<string, number> = {};
  for (const row of scTotalRows) {
    const micros = Number(row.total_micros);
    if (Number.isFinite(micros) && micros > 0) {
      scTotalsByCurrency[row.currency] = micros;
    }
  }

  // 2. Roster appearances — DISTINCT non-host channels that commented.
  // The subquery resolves the host channel inline; we exclude it so the
  // streamer's own messages don't render as a "guest" appearance.
  const appearanceRows = native ? await native.appearances(streamId) : await dbi!.execute<{
    channel_id: string;
    channel_slug: string;
    channel_display_name: string;
    channel_avatar_url: string | null;
    first_seen_at: string;
    event_count: number;
  }>(sql`
    SELECT c.id           AS channel_id,
           c.slug         AS channel_slug,
           c.display_name AS channel_display_name,
           c.avatar_url   AS channel_avatar_url,
           MIN(ce.ts_emitted) AS first_seen_at,
           COUNT(*)::int      AS event_count
    FROM chat_event ce
    JOIN channel c ON c.id = ce.author_channel_uuid
    WHERE ce.stream_id = ${streamId}
      AND ce.author_channel_uuid IS NOT NULL
      AND ce.author_channel_uuid <> (
        SELECT channel_id FROM stream WHERE id = ${streamId}
      )
    GROUP BY c.id, c.slug, c.display_name, c.avatar_url
    ORDER BY first_seen_at ASC
  `);

  // 3. Notable events timeline, capped. Left join to channel so events from
  // roster members carry chip identity without a second pass on the client.
  const eventRows = native ? await native.events(streamId) : await dbi!
    .select({
      id: chatEvent.id,
      eventType: chatEvent.eventType,
      authorDisplayName: chatEvent.authorDisplayName,
      authorPhotoUrl: chatEvent.authorPhotoUrl,
      authorChannelSlug: channel.slug,
      authorChannelDisplayName: channel.displayName,
      authorChannelAvatarUrl: channel.avatarUrl,
      isOwner: chatEvent.isOwner,
      isModerator: chatEvent.isModerator,
      message: chatEvent.message,
      // Only pull message runs when the stringified body looks like it
      // contains :shortcode: stamps. Text-only SCs pay zero extra bytes;
      // a 200-row sample had 18 custom-emoji events at ~1.2 KB of
      // message JSON each.
      messageRuns: sql<unknown>`
        CASE
          WHEN COALESCE(${chatEvent.message}, '') ~ ':[^:]+:'
          THEN ${chatEvent.rawJson}->'message'
          ELSE NULL
        END
      `,
      stickerUrl: sql<string | null>`
        CASE
          WHEN ${chatEvent.eventType} = 'super_sticker'
          THEN ${chatEvent.rawJson}->>'stickerUrl'
          ELSE NULL
        END
      `,
      amountMicros: chatEvent.amountMicros,
      currency: chatEvent.currency,
      bodyBackgroundColor: chatEvent.bodyBackgroundColor,
      tsEmitted: chatEvent.tsEmitted,
      tsOffsetSeconds: chatEvent.tsOffsetSeconds,
    })
    .from(chatEvent)
    .leftJoin(channel, eq(channel.id, chatEvent.authorChannelUuid))
    .where(eq(chatEvent.streamId, streamId))
    .orderBy(desc(chatEvent.tsEmitted))
    .limit(TIMELINE_LIMIT);

  // Re-sort chronologically. We pulled DESC + LIMIT to get the LATEST N
  // (relevant when ingest persists thousands of events); the UI renders ASC.
  eventRows.reverse();

  return {
    ...(fetchedAtMs === undefined ? {} : { fetchedAtMs }),
    state: {
      status: stateRow.status,
      mode: stateRow.mode,
      totalMessagesSeen: stateRow.totalMessagesSeen,
      uniqueChattersSeen: stateRow.uniqueChattersSeen,
      peakMessagesPerMinute: stateRow.peakMessagesPerMinute,
      scTotalsByCurrency,
      eventsPersisted: stateRow.eventsPersisted,
      // Scalar subqueries come back through postgres.js as whatever the
      // column OID says; `::int` keeps it numeric, Number() is belt-and-braces.
      paidEventCount: Number(stateRow.paidEventCount) || 0,
    },
    rosterAppearances: appearanceRows.map((r) => ({
      channelId: r.channel_id,
      channelSlug: r.channel_slug,
      channelDisplayName: r.channel_display_name,
      channelAvatarUrl: r.channel_avatar_url,
      firstSeenAt: r.first_seen_at,
      eventCount: r.event_count,
    })),
    notableEvents: eventRows.map((r) => ({
      id: r.id,
      eventType: r.eventType as ChatEventType,
      authorDisplayName: r.authorDisplayName,
      authorPhotoUrl: r.authorPhotoUrl,
      authorChannel: r.authorChannelSlug
        ? {
            slug: r.authorChannelSlug,
            displayName: r.authorChannelDisplayName ?? '',
            avatarUrl: r.authorChannelAvatarUrl,
          }
        : null,
      isOwner: r.isOwner,
      isModerator: r.isModerator,
      message: r.message,
      messageParts: compactMessageRuns(r.messageRuns),
      stickerUrl: compactStickerUrl(r.stickerUrl),
      amountMicros: r.amountMicros,
      currency: r.currency,
      bodyBackgroundColor: r.bodyBackgroundColor,
      tsEmitted: r.tsEmitted,
      tsOffsetSeconds: r.tsOffsetSeconds,
    })),
  };
}

/** Cap so the SVG chart stays small even for 12+ hour streams. */
const MAX_BUCKETS = 360;

/**
 * Time-bucketed monitor data for the watch-page chart. Returns null when
 * we have no `actualStartAt` (the chart's X axis would be undefined) or
 * the query throws (e.g. table missing during partial rollout). All three
 * series come back together so the client renders a single chart.
 *
 * Bucket width adapts to keep the chart under MAX_BUCKETS data points —
 * 60s buckets up to 6h, then 120s to 12h, then 300s beyond. The chart's
 * X-axis label rolls up to "h" once the stream is longer than 1h.
 */
export async function getStreamMonitorSeries(
  streamId: string,
  // Dates can return as strings here when the caller pulled them from a
  // Next.js `unstable_cache` boundary (the page-level stream query is
  // cached, and JSON serialization loses Date typing). Accept either.
  actualStartAt: Date | string | null,
  actualEndAt: Date | string | null,
): Promise<MonitorSeries | null> {
  const startDate = coerceDate(actualStartAt);
  if (!startDate) return null;
  const endDate = coerceDate(actualEndAt);
  try {
    return await readPublicData('monitor', [streamId, startDate.getTime(), endDate?.getTime() ?? null],
      (markPartial) => fetchMonitorSeries(streamId, startDate, endDate, markPartial));
  } catch (err) {
    console.warn('monitor series: query failed; hiding chart', {
      streamId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function coerceDate(value: Date | string | null): Date | null {
  if (value == null) return null;
  if (value instanceof Date) return value;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

async function fetchMonitorSeries(
  streamId: string,
  actualStartAt: Date,
  actualEndAt: Date | null,
  markPartial: () => void,
): Promise<MonitorSeries | null> {
  const quotaSavings = webQuotaSavingsEnabled();
  const fetchedAtMs = quotaSavings ? Date.now() : undefined;
  const native=getNativeWebStore(createD1ChatReadStore);
  const dbi = native ? undefined : getDb();
  const endMs = (actualEndAt ?? new Date()).getTime();
  const startMs = actualStartAt.getTime();
  const durationSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (durationSeconds <= 0) return null;

  // Adaptive bucket width: stay under MAX_BUCKETS for very long streams.
  const bucketSeconds =
    durationSeconds <= 60 * MAX_BUCKETS
      ? 60
      : durationSeconds <= 120 * MAX_BUCKETS
        ? 120
        : quotaSavings ? Math.max(300, Math.ceil(durationSeconds / MAX_BUCKETS)) : 300;
  const bucketCount = Math.max(
    1,
    Math.ceil(durationSeconds / bucketSeconds),
  );

  // postgres-js (Drizzle's driver) rejects Date params inside tagged-template
  // `sql`, so pass the ISO string and let Postgres cast to timestamptz.
  const startIso = actualStartAt.toISOString();

  const scRows = native ? await native.buckets(streamId,startIso,bucketSeconds,bucketCount) : await dbi!.execute<{
    bucket_idx: number;
    sc_count: number;
  }>(sql`
    SELECT
      LEAST(${bucketCount - 1}, GREATEST(0, FLOOR(COALESCE(ts_offset_seconds, EXTRACT(EPOCH FROM (ts_emitted - ${startIso}::timestamptz)))::numeric / ${bucketSeconds}))::int) AS bucket_idx,
      COUNT(*)::int AS sc_count
    FROM chat_event
    WHERE stream_id = ${streamId}
      AND event_type IN ${PAID_EVENT_TYPES_SQL}
    GROUP BY bucket_idx
  `);

  // The viewer-snapshot table arrived in migration 0029. During a partial
  // rollout the table may not exist yet — when that happens postgres throws
  // 42P01 (undefined_table). Treat as "no viewer data" instead of failing
  // the whole chart so the chat/SC series still render.
  //
  // Pull raw samples (no bucket aggregation) so the chart can draw a
  // continuous line through them. Bucketing chopped the viewer series
  // into disconnected segments when poll cadence was sparser than the
  // bucket window (live-tier interval varies channel-by-channel between
  // 30s and ~3min; a 120s bucket leaves gaps in either direction). For
  // very long streams we cap the sample count to MAX_BUCKETS × 2 via a
  // server-side decimation so the SVG path stays cheap to render — every
  // Nth row is selected via ROW_NUMBER().
  const SAMPLE_CAP = MAX_BUCKETS * 2;
  // Legacy integer-step thinning admitted at most 2*cap-1 points. Preserve
  // that rollback budget, including mandatory outage endpoints.
  const DISPLAY_CAP = quotaSavings ? SAMPLE_CAP : SAMPLE_CAP * 2 - 1;
  let viewerRows: { sampled_at: Date; viewers: number; segment: number; fragmented: boolean }[] = [];
  let viewerHistoryFragmented = false;
  let viewerReadComplete = false;
  try {
    viewerRows = native ? await native.viewers(streamId,startIso,quotaSavings) : (await dbi!.execute<{
      sampled_at: Date;
      viewers: number;
    }>(sql`
      WITH observed AS (
        SELECT sampled_at,viewers FROM stream_viewer_snapshot
          WHERE stream_id=${streamId} AND sampled_at>=${startIso}::timestamptz
        UNION
        SELECT point.sampled_at,point.viewers FROM stream_viewer_rollup r
          CROSS JOIN LATERAL (VALUES(r.first_at,r.first_viewers),(r.min_at,r.min_viewers),
            (r.max_at,r.max_viewers),(r.last_at,r.last_viewers)) point(sampled_at,viewers)
          WHERE r.stream_id=${streamId} AND r.last_at>=${startIso}::timestamptz
            AND point.sampled_at>=${startIso}::timestamptz
      ), gaps AS (
        SELECT *,CASE WHEN sampled_at-lag(sampled_at) OVER(ORDER BY sampled_at)>interval '10 minutes'
          THEN 1 ELSE 0 END AS outage FROM observed
      ), boundaries AS (
        SELECT *,outage=1 OR coalesce(lead(outage) OVER(ORDER BY sampled_at),0)=1 AS boundary FROM gaps
      ), ranked AS (
        SELECT *,sum(outage) OVER(ORDER BY sampled_at)::int AS segment,
          row_number() OVER(ORDER BY sampled_at) AS rn,count(*) OVER() AS total,
          row_number() OVER(ORDER BY viewers DESC,sampled_at) AS peak_rank FROM boundaries
      ), protected AS (
        SELECT *,boundary OR rn=1 OR rn=total OR peak_rank=1 AS mandatory FROM ranked
      ), counted AS (
        SELECT *,count(*) FILTER(WHERE mandatory) OVER() AS required FROM protected
      ), candidates AS (
        SELECT * FROM counted WHERE mandatory OR ${quotaSavings ? sql`
          total<=${SAMPLE_CAP} OR rn=1 OR peak_rank=1
          OR floor((rn-1)::numeric*${SAMPLE_CAP-1}/greatest(1,total-1))
            > floor((rn-2)::numeric*${SAMPLE_CAP-1}/greatest(1,total-1))
        ` : sql`rn % greatest(1,(total/${SAMPLE_CAP})::int)=0`}
      ), limited AS (
        SELECT * FROM candidates
        ORDER BY mandatory DESC,rn
        LIMIT ${DISPLAY_CAP}
      ), result AS (
        SELECT sampled_at,viewers,segment,false AS fragmented FROM limited
          WHERE required<=${DISPLAY_CAP}
        UNION ALL
        SELECT NULL::timestamptz,NULL::integer,NULL::integer,true
          WHERE EXISTS(SELECT FROM counted WHERE required>${DISPLAY_CAP})
      ) SELECT * FROM result ORDER BY sampled_at
    `)) as unknown as { sampled_at: Date; viewers: number; segment: number; fragmented: boolean }[];
    viewerHistoryFragmented = viewerRows.some(row => row.fragmented);
    viewerRows = viewerRows.filter(row => !row.fragmented);
    viewerReadComplete = true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('stream_viewer_snapshot') && !msg.includes('stream_viewer_rollup')) throw err;
    markPartial();
  }

  const scByBucket = new Map<number, number>();
  for (const r of scRows) {
    scByBucket.set(r.bucket_idx, r.sc_count);
  }

  const buckets: MonitorSeries['buckets'] = [];
  for (let i = 0; i < bucketCount; i++) {
    buckets.push({
      offsetSeconds: i * bucketSeconds,
      scCount: scByBucket.get(i) ?? 0,
      viewers: null,
    });
  }

  const viewerSamples = viewerRows.map((r, index) => {
    // Subquery-projected timestamps come back as strings from postgres.js
    // (the type-OID round-trip on derived columns isn't preserved), so
    // coerce defensively rather than trusting the declared Date type.
    const sampledAt = r.sampled_at instanceof Date ? r.sampled_at : new Date(r.sampled_at);
    return {
      offsetSeconds: Math.max(0, (sampledAt.getTime() - startMs) / 1000),
      viewers: r.viewers,
      ...(index > 0 && r.segment !== viewerRows[index - 1]!.segment ? {breakBefore:true} : {}),
    };
  });

  return {
    // Cache exclusion alone is insufficient: SSR freshness also controls the
    // client's initial recovery GET. A partial read must not suppress it.
    ...(fetchedAtMs === undefined || !viewerReadComplete ? {} : { fetchedAtMs }),
    durationSeconds,
    bucketSeconds,
    buckets,
    viewerSamples,
    viewerGapsVerified: true,
    ...(viewerHistoryFragmented ? {viewerHistoryFragmented:true as const} : {}),
    hasViewerSeries: viewerSamples.length > 0,
  };
}
