import { and, eq, isNotNull } from 'drizzle-orm';
import { streamCollaborator } from './schema';
import type { DB } from './index';

/**
 * Roster channel ids on approved `stream_collaborator` rows for `streamId`.
 * Pending / unmatched rows are omitted — they are unreviewed LLM output.
 */
export async function getApprovedCollabChannelIds(
  dbi: DB,
  streamId: string,
): Promise<string[]> {
  const rows = await dbi
    .select({ channelId: streamCollaborator.matchedChannelId })
    .from(streamCollaborator)
    .where(
      and(
        eq(streamCollaborator.streamId, streamId),
        eq(streamCollaborator.reviewStatus, 'approved'),
        isNotNull(streamCollaborator.matchedChannelId),
      ),
    );
  const ids: string[] = [];
  for (const row of rows) {
    if (row.channelId) ids.push(row.channelId);
  }
  return ids;
}
