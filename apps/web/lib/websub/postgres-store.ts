import {getDb,channelPlatformLink,clipChannel,websubEvent,recordVerifiedWebsubTopic,findChannelByPlatformId,applyChannelSnapshot,pickPollIntervalSeconds,eq,and} from '@tsukimi/db';
import type {WebsubStore} from './store';
/** Original source statements and callback transaction boundary. */
export function createPostgresWebsubStore():WebsubStore {
 return {
  findTalent:channelId=>findChannelByPlatformId(getDb(),'youtube',channelId),
  async applySnapshot(link,_channelId,snapshot){
   return getDb().transaction(async tx=>{
    const result=await applyChannelSnapshot(tx,{channelId:link.channelId,platform:'youtube',channelMeta:snapshot.channel,streams:snapshot.streams});
    // An applied snapshot is a successful refresh, so it advances the success
    // clock too; otherwise the home stale banner fires for a just-updated channel.
    const refreshedAt=new Date();
    await tx.update(channelPlatformLink).set({lastPolledAt:refreshedAt,lastSuccessfulPollAt:refreshedAt,pollIntervalSeconds:pickPollIntervalSeconds(result)}).where(eq(channelPlatformLink.id,link.linkId));
    return result;
   });
  },
  async enqueue(input){
   const insert=getDb().insert(websubEvent).values({platform:'youtube',platformChannelId:input.platformChannelId,platformVideoId:input.platformVideoId,publishedAt:input.publishedAt,processedAt:input.processed?new Date():null}).onConflictDoNothing();
   if(!input.processed){await insert;return true;}
   return (await insert.returning({id:websubEvent.id})).length>0;
  },
  async lookupVerification(kind,channelId){
   if(kind==='clips'){
    const [row]=await getDb().select({id:clipChannel.id,attemptedAt:clipChannel.websubSubscribeAttemptedAt}).from(clipChannel).where(and(eq(clipChannel.platform,'youtube'),eq(clipChannel.platformChannelId,channelId),eq(clipChannel.reviewStatus,'approved'))).limit(1);
    return row?{id:row.id,subscribeAttemptedAt:row.attemptedAt}:null;
   }
   const [row]=await getDb().select({id:channelPlatformLink.id,subscribeAttemptedAt:channelPlatformLink.websubSubscribeAttemptedAt}).from(channelPlatformLink).where(and(eq(channelPlatformLink.platform,'youtube'),eq(channelPlatformLink.platformChannelId,channelId))).limit(1);
   return row??null;
  },
  async recordVerification(input){
   const table=input.kind==='youtube'?channelPlatformLink:clipChannel;
   await getDb().transaction(async tx=>{
    await tx.update(table).set({websubExpiresAt:input.expiresAt}).where(eq(table.id,input.rowId));
    await recordVerifiedWebsubTopic(tx,input.kind,input.channelId,input.topic);
   });
  },
 };
}
