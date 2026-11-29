import { sql, type SQL } from 'drizzle-orm';

/** Both writes belong to the callback's transaction: no half-recorded lease. */
export async function recordVerifiedWebsubTopic(
  tx: { execute(query: SQL): PromiseLike<unknown> },
  callbackKind: 'youtube' | 'clips',
  channelId: string,
  topic: string,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO websub_subscription (callback_kind, platform_channel_id, topic)
    VALUES (${callbackKind}, ${channelId}, ${topic})
    ON CONFLICT (callback_kind, platform_channel_id)
    DO UPDATE SET topic = EXCLUDED.topic, verified_at = now()
  `);
}
