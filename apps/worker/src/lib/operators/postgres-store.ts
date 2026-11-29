import {clipVideo,eq,sql} from '@tsukimi/db';
import {db} from '../db';
import {runViewerRetention} from '../viewer-retention';
import type {OperatorStore,SpanRow} from './store';
/** Original source queries remain the default until full worker activation. */
export function createPostgresOperatorStore():OperatorStore {
 const database=db();
 return {
  async prune(days,signal,conversion) {
   const schema=await database.execute<{available:boolean}>(sql`SELECT to_regprocedure('public.maintain_viewer_snapshots(integer,integer,uuid,boolean)') IS NOT NULL AS available`);
   if(schema[0]?.available)return {tiered:true,totals:await runViewerRetention(database,days,signal,Date.now,conversion)};
   const result=await database.execute<{deleted:number}>(sql`WITH deleted AS (DELETE FROM stream_viewer_snapshot WHERE sampled_at < NOW() - (${days}::int * INTERVAL '1 day') RETURNING 1) SELECT COUNT(*)::int AS deleted FROM deleted`);
   return {tiered:false,deleted:result[0]?.deleted??0};
  },
  async spans(limit,after) {return database.execute<SpanRow>(sql`SELECT id,description,duration_seconds,source_platform_video_id FROM clip_video WHERE span_method IS NULL AND source_platform_video_id IS NOT NULL AND description IS NOT NULL ${after?sql`AND id > ${after}::uuid`:sql``} ORDER BY id LIMIT ${limit}`);},
  async writeSpan(id,span) {await database.update(clipVideo).set({sourceStartSeconds:span.startSeconds,sourceEndSeconds:span.endSeconds,spanMethod:span.method,spanConfidence:span.confidence}).where(eq(clipVideo.id,id));},
 };
}
