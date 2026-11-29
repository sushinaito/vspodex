import { chatEvent, chatIngestState, eq, sql, type NewChatEvent } from '@tsukimi/db';
import type { WorkerDb } from '../db';
import type { ChatSnapshot } from './flush';

/** A data-modifying CTE commits events and their counter delta together.
 * Retrying an ambiguous commit inserts zero duplicates and adds zero to the
 * counter. There is no HTTP wait or extra transaction round trip.
 */
export function chatFlushStatement(
  dbi: WorkerDb,
  streamId: string,
  rows: NewChatEvent[],
  state: ChatSnapshot,
) {
  const update = dbi.update(chatIngestState).set({
    ...state.aggregate,
    lastEventTs: state.lastEventTs ?? undefined,
    updatedAt: new Date(),
    ...(rows.length ? {
      eventsPersisted: sql`${chatIngestState.eventsPersisted} + (SELECT count(*)::int FROM chat_flush_inserted)`,
    } : {}),
  }).where(eq(chatIngestState.streamId, streamId));
  if (!rows.length) return update.getSQL();
  const insert = dbi.insert(chatEvent).values(rows)
    .onConflictDoNothing({ target: [chatEvent.streamId, chatEvent.actionId] })
    .returning({ id: chatEvent.id });
  return sql`WITH chat_flush_inserted AS (${insert.getSQL()}) ${update.getSQL()}`;
}
