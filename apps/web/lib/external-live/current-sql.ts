import { externalLiveEnabled, sql } from '@tsukimi/db';
import { EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS } from './timing';
/** Shared by host refresh, multiview suggestions and homepage event previews. */
export function currentExternalBroadcastSql(
  broadcastAlias: string,
  personAlias: string,
  collabAlias: string,
) {
  for (const name of [broadcastAlias, personAlias, collabAlias]) {
    if (!/^[a-z_]+$/.test(name)) throw new Error('Invalid SQL alias');
  }
  const b = sql.raw(broadcastAlias),
    p = sql.raw(personAlias),
    c = sql.raw(collabAlias);
  if (!externalLiveEnabled()) return sql`${b}.expires_at>now()`;
  return sql`EXISTS(SELECT 1 FROM external_streamer_live_state q
    JOIN LATERAL external_live_accounts(${p}.id) a ON a.platform=q.platform AND a.account_key=q.account_key
    WHERE q.external_streamer_id=${p}.id AND q.current_stream_id=${b}.id
      AND q.state='live' AND q.checked_at>now()-${EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS}*interval '1 millisecond')
    AND ${b}.id IN (${c}.external_youtube_stream_id,${c}.external_twitch_stream_id)`;
}
