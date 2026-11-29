import {createNativeCursorEvidence,createNativePartyRecheck} from './cursor-evidence-native';
import {createD1CursorReviewStore,createD1CursorWriter,createD1CursorReader,createD1CursorTwitchWriter} from '@tsukimi/db/d1';
import {cursorReviewerRequest,CursorReportOnly,type CursorReviewerStore} from './cursor-contracts';

/** Trusted, explicit batch-reviewer composition. No database URL or raw D1
 * authority is delegated to the agent. Product writes need mode 'write';
 * without it the reviewer is report-only. Ready defaults to write mode.
 */
export function createNativeCursorReviewer(
  binding:Parameters<typeof createD1CursorWriter>[0],
  options:{mode?:'write'|'report-only';ready?:boolean;evidenceClaim?:(run:string)=>void;partyClaim?:(run:string)=>void}={},
):CursorReviewerStore {
  const mode=options.mode??'report-only',ready=options.ready??mode==='write';
  if(mode!=='write'&&mode!=='report-only')throw new Error('Invalid Cursor reviewer mode');
  if(typeof ready!=='boolean')throw new Error('Invalid Cursor reviewer readiness');
  const lifecycle=createD1CursorReviewStore(binding),writer=createD1CursorWriter(binding),reader=createD1CursorReader(binding);
  const twitch=createD1CursorTwitchWriter(binding,'cursor_batch_reviewer');
  const evidence=createNativeCursorEvidence(binding,{role:'cursor_batch_reviewer',claim:options.evidenceClaim});
  const party=createNativePartyRecheck(binding,{role:'cursor_batch_reviewer',claim:options.partyClaim});
  return {close:async()=>{},async call(input) {
    const request=cursorReviewerRequest.parse(input);
    switch(request.operation) {
      case 'capabilities':return {
        role:'cursor_batch_reviewer',storage:'d1',mode,ready,
        operations:['capabilities','claim','scope','read','lookup_identities','find_collaborators','party_recheck','mutate','create_event','upsert_twitch','finish'],
        max_mutations:48,max_event_members:64,max_twitch_evidence_bytes:8192,
        // Claim/write transport alone is not a complete evidence workflow.
        evidence_reads:true,
      };
      case 'claim':return lifecycle.claim(request.batch_id,request.owner_id);
      case 'scope':return lifecycle.assertOwner(request.batch_id,request.owner_id);
      case 'read':return reader.read(request.batch_id,request.owner_id,request.query);
      case 'lookup_identities':return reader.lookupIdentities(request.batch_id,request.owner_id,request.query);
      case 'find_collaborators':return evidence({stream_id:request.stream_id,batch_id:request.batch_id,owner_id:request.owner_id,run_id:request.owner_id,suspects:request.suspects});
      case 'party_recheck':return party({stream_id:request.stream_id,external_id:request.external_id,peer_id:request.peer_id,batch_id:request.batch_id,owner_id:request.owner_id,run_id:request.owner_id});
      case 'upsert_twitch':
        if(mode==='report-only')throw new CursorReportOnly();
        return twitch.upsert({batch_id:request.batch_id,owner_id:request.owner_id,evidence:request.evidence});
      case 'finish':return lifecycle.finish(request.batch_id,request.owner_id,request.succeeded);
      case 'mutate':
        if(mode==='report-only')throw new CursorReportOnly();
        return writer.mutate(request.batch_id,request.owner_id,request.mutations);
      case 'create_event':
        if(mode==='report-only')throw new CursorReportOnly();
        return writer.createEvent(request.batch_id,request.owner_id,request.event,request.members);
    }
  }};
}
