import { sql } from '@tsukimi/db';
import { extractExternalStreamers } from './extract-external-streamers';
import type { WorkerDb } from './db';
import {isNativeCollaboratorMaintenance,type NativeCollaboratorMaintenanceStore} from './collaborator-maintenance-store';

/** Exact public channel references only. Existing approved identities, no
 * provider calls, new identities, fuzzy matching or transitive team guesses. */
export async function linkKnownExternalMentions(dbi: WorkerDb | NativeCollaboratorMaintenanceStore, streams: Array<{
  id: string; title: string; description: string | null; hostSlug?: string; hostName?: string;
}>) {
  const references = streams.flatMap(s => extractExternalStreamers(
    `${s.title}\n${s.description ?? ''}`, [], s.hostSlug ? { slug: s.hostSlug, extraTokens: s.hostName ? [s.hostName] : [] } : undefined,
  ).slice(0, 8).map(ref => ({ streamId: s.id, ...ref }))).slice(0, 250);
  if (!references.length) return 0;
  if (isNativeCollaboratorMaintenance(dbi)) return dbi.linkKnownExternalReferences(references);
  const rows = await dbi.execute(sql`
    WITH refs AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(references)}::jsonb)
        AS r("streamId" uuid, "rawName" text, platform text, "platformHandle" text, "platformChannelId" text)
    ), matches AS (
      SELECT DISTINCT ON (r."streamId", es.id) r.*, es.id AS external_id
      FROM refs r JOIN external_streamer es ON es.review_status='approved' AND (
        (es.platform=r.platform AND ((r."platformHandle" IS NOT NULL AND lower(es.platform_handle)=lower(r."platformHandle"))
          OR (r."platformChannelId" IS NOT NULL AND es.platform_channel_id=r."platformChannelId")))
        OR (es.secondary_platform=r.platform AND ((r."platformHandle" IS NOT NULL AND lower(es.secondary_handle)=lower(r."platformHandle"))
          OR (r."platformChannelId" IS NOT NULL AND es.secondary_channel_id=r."platformChannelId")))
      )
      -- A registered host channel is never its own external collaborator.
      JOIN stream host ON host.id=r."streamId"
      WHERE NOT EXISTS (SELECT 1 FROM channel_platform_link p
        WHERE p.channel_id=host.channel_id AND p.platform::text=r.platform
          AND ((r."platformHandle" IS NOT NULL AND lower(p.platform_handle)=lower(r."platformHandle"))
            OR (r."platformChannelId" IS NOT NULL AND p.platform_channel_id=r."platformChannelId")))
      ORDER BY r."streamId", es.id, r."rawName"
    )
    INSERT INTO stream_collaborator
      (stream_id, raw_name, external_streamer_id, confidence, review_status, source)
    SELECT m."streamId", m."rawName", m.external_id, 1, 'approved', 'regex'
    FROM matches m WHERE NOT EXISTS (SELECT 1 FROM stream_collaborator sc
      WHERE sc.stream_id=m."streamId" AND sc.external_streamer_id=m.external_id)
    ON CONFLICT (stream_id, raw_name) DO NOTHING RETURNING id
  `);
  return rows.length;
}
