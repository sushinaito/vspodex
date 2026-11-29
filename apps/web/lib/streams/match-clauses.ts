/**
 * SQL fragments shared by stream listing filters and search match clauses.
 * Kept identical to the inlined originals — do not "simplify" the SQL.
 */
import { stream, sql } from '@tsukimi/db';

/**
 * Free-chat rooms classify as `chat` but are their own category (フリーチャット,
 * not 雑談). Same fragment used by `buildCategoryCondition` and
 * `streamMatchClause`.
 */
export const notFreeChatTopicSql = sql`${stream.topicSlug} IS DISTINCT FROM 'freechat'`;
