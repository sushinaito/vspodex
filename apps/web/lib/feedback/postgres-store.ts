import {getDb,sql,userFeedback,userProfile,eq,desc} from '@tsukimi/db';
import {MAX_FEEDBACK_PER_PROFILE,MAX_FEEDBACK_PER_IP,MAX_ANON_FEEDBACK_PER_DAY,MAX_FEEDBACK_TOTAL} from '@/lib/feedback';
import type {FeedbackStore,FeedbackInput} from './store';
async function submit({profileId,category,body,ipHash,pagePath,userAgent}:FeedbackInput):Promise<boolean> {
  const db = getDb();
  // One round-trip: count the sender and the table, then insert only when
  // every ceiling still has room. Signed-in senders are capped per profile;
  // anonymous senders per hashed address AND per rolling day table-wide, so
  // neither an account farm nor a botnet walking the per-minute limiter on
  // every isolate can fill the free-tier database.
  const senderCeiling = profileId
    ? sql`usage.profile_total < ${MAX_FEEDBACK_PER_PROFILE}`
    : sql`usage.sender_total < ${MAX_FEEDBACK_PER_IP} AND usage.anon_day < ${MAX_ANON_FEEDBACK_PER_DAY}`;
  const rows = (await db.execute(sql`
    WITH usage AS (
      SELECT
        (SELECT count(*) FROM user_feedback WHERE user_id = ${profileId}::uuid) AS profile_total,
        (SELECT count(*) FROM user_feedback WHERE user_id IS NULL AND ip_hash = ${ipHash}) AS sender_total,
        (SELECT count(*) FROM user_feedback
          WHERE user_id IS NULL AND created_at > now() - interval '24 hours') AS anon_day,
        (SELECT count(*) FROM user_feedback) AS total_rows
    ), inserted AS (
      INSERT INTO user_feedback (user_id, category, body, ip_hash, page_path, user_agent)
      SELECT ${profileId}::uuid, ${category}, ${body}, ${ipHash}, ${pagePath}, ${userAgent}
      FROM usage
      WHERE usage.total_rows < ${MAX_FEEDBACK_TOTAL}
        AND ${senderCeiling}
      RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM inserted) AS inserted
    FROM usage
  `)) as unknown as { inserted: boolean }[];

  return rows[0]?.inserted === true;
}
export function createPostgresFeedbackStore():FeedbackStore {
 return {submit,listAdmin:()=>getDb().select({id:userFeedback.id,category:userFeedback.category,body:userFeedback.body,pagePath:userFeedback.pagePath,userAgent:userFeedback.userAgent,createdAt:userFeedback.createdAt,username:userProfile.username,displayName:userProfile.displayName}).from(userFeedback).leftJoin(userProfile,eq(userFeedback.userId,userProfile.id)).orderBy(desc(userFeedback.createdAt)).limit(50)};
}
