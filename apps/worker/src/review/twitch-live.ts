import type postgres from 'postgres';
import type { Input } from './contracts';
import { twitchLiveUpsertSql } from './twitch-live-sql';

type Target = NonNullable<Input<'review_snapshot'>['twitch']>;

/** Only the linked, approved person's Twitch slot and compact playback state. */
export async function readTwitchSnapshot(tx: postgres.TransactionSql, hostId: string, target: Target) {
  const [row] = await tx`SELECT person.id AS external_streamer_id,
    CASE WHEN person.platform='twitch' THEN person.platform_channel_id ELSE person.secondary_channel_id END AS broadcaster_id,
    CASE WHEN person.platform='twitch' THEN person.platform_handle ELSE person.secondary_handle END AS handle,
    current.id AS target_id, current.external_streamer_id AS target_external_streamer_id,
    to_char(current.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expected_updated_at,
    CASE WHEN ready.id IS NULL THEN null ELSE jsonb_build_object('id',ready.id,
      'platform_video_id',ready.platform_video_id,'status',ready.status,
      'actual_start_at',ready.actual_start_at) END AS live_page
    FROM public.external_streamer person
    LEFT JOIN public.external_stream current ON current.platform='twitch' AND current.platform_video_id=${target.broadcast_id}
    LEFT JOIN LATERAL (
      SELECT id,platform_video_id,status,actual_start_at FROM public.external_stream
      WHERE external_streamer_id=person.id AND platform='twitch' AND status='live' AND expires_at>now()
        AND platform_video_id ~ '^[0-9]{1,32}$'
      ORDER BY actual_start_at DESC NULLS LAST LIMIT 1
    ) ready ON true
    WHERE person.id=${target.external_streamer_id} AND person.review_status='approved'
      AND (person.platform='twitch' OR person.secondary_platform='twitch')
      AND EXISTS (SELECT 1 FROM public.stream_collaborator chip
        WHERE chip.stream_id=${hostId} AND chip.external_streamer_id=person.id)
      AND length(CASE WHEN person.platform='twitch' THEN person.platform_channel_id ELSE person.secondary_channel_id END)<=32
      AND length(CASE WHEN person.platform='twitch' THEN person.platform_handle ELSE person.secondary_handle END)<=25`;
  return row ?? null;
}

export async function publishTwitchLive(tx: postgres.TransactionSql, a: Input<'review_twitch_live'>) {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`review-twitch:${a.external_streamer_id}`},0))`;
  const [fresh] = await tx`SELECT ${a.observed_at}::timestamptz BETWEEN now()-interval '5 minutes' AND now()
    AND ${a.started_at}::timestamptz<=${a.observed_at}::timestamptz
    AND ${a.started_at}::timestamptz+interval '36 hours'>now() AS valid`;
  if (!fresh?.valid) return {status:'invalid_live_evidence',changed:0};
  const rows = await tx.unsafe(twitchLiveUpsertSql,[tx.json({
    host_id:a.stream_id,external_id:a.external_streamer_id,broadcaster_id:a.broadcaster_id,
    handle:a.handle,broadcast_id:a.broadcast_id,started_at:a.started_at,observed_at:a.observed_at,
    expected_updated_at:a.expected_updated_at,title:a.title,thumbnail_url:a.thumbnail_url,
  })]);
  // Recheck the identity/chip after an upsert may have waited for another writer.
  // The caller rolls back an applied write if this final scope changed.
  const current = await readTwitchSnapshot(tx,a.stream_id,a);
  const sameIdentity = current?.broadcaster_id === a.broadcaster_id
    && typeof current.handle === 'string' && current.handle.toLowerCase() === a.handle.toLowerCase();
  if (rows.length && !sameIdentity) return {status:'identity_changed',changed:1};
  const page = rows[0] ?? (sameIdentity && current?.live_page
    && Date.parse(current.live_page.actual_start_at) >= Date.parse(a.started_at) ? current.live_page : null);
  return {status:rows.length ? 'applied' : page ? 'unchanged' : 'stale_or_ineligible',changed:rows.length,
    ...(page ? {live_page:{id:page.id,platform_video_id:page.platform_video_id,status:'live',
      watch_path:`/watch/twitch/${page.platform_video_id}`}} : {})};
}
