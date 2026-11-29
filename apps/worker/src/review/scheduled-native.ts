import {createD1ScheduledReader,createD1ScheduledWriter,createD1CursorTwitchWriter} from '@tsukimi/db/d1';
import {createNativeCursorEvidence,createNativePartyRecheck} from './cursor-evidence-native';
import {CursorReportOnly} from './cursor-contracts';
import {scheduledReviewerRequest,type ScheduledReviewerStore} from './scheduled-contracts';

/** Original scheduled role selected by trusted composition. No request can
 * choose a role, borrow batch credentials or receive a backend SQL connection.
 * Product writes need mode 'write'; without it the role is report-only. Ready defaults to write mode.
 */
export function createNativeScheduledReviewer(
  binding:Parameters<typeof createD1ScheduledWriter>[0],
  options:{mode?:'write'|'report-only';ready?:boolean;evidenceClaim?:(run:string)=>void;partyClaim?:(run:string)=>void}={},
):ScheduledReviewerStore {
  const mode=options.mode??'report-only',ready=options.ready??mode==='write';
  if(mode!=='write'&&mode!=='report-only')throw new Error('Invalid scheduled reviewer mode');
  if(typeof ready!=='boolean')throw new Error('Invalid scheduled reviewer readiness');
  const reader=createD1ScheduledReader(binding),writer=createD1ScheduledWriter(binding);
  const twitch=createD1CursorTwitchWriter(binding,'grok_second_pass');
  const evidence=createNativeCursorEvidence(binding,{role:'grok_second_pass',claim:options.evidenceClaim});
  const party=createNativePartyRecheck(binding,{role:'grok_second_pass',claim:options.partyClaim});
  return {close:async()=>{},async call(input) {
    const request=scheduledReviewerRequest.parse(input);
    switch(request.operation){
      case 'capabilities':return {role:'grok_second_pass',storage:'d1',mode,ready,
        operations:['capabilities','scope','read','lookup_identities','find_collaborators','party_recheck','mutate','create_event','upsert_twitch'],
        max_scope_streams:4096,max_mutations:48,max_event_members:64,max_twitch_evidence_bytes:8192,evidence_reads:true};
      case 'scope':return reader.scope();
      case 'read':return reader.read(request.query);
      case 'lookup_identities':return reader.lookupIdentities(request.query);
      case 'find_collaborators':return evidence({stream_id:request.stream_id,run_id:request.run_id,suspects:request.suspects});
      case 'party_recheck':return party({stream_id:request.stream_id,external_id:request.external_id,peer_id:request.peer_id,run_id:request.run_id});
      case 'mutate':
        if(mode==='report-only')throw new CursorReportOnly();
        return writer.mutate(request.mutations);
      case 'create_event':
        if(mode==='report-only')throw new CursorReportOnly();
        return writer.createEvent(request.event,request.members);
      case 'upsert_twitch':
        if(mode==='report-only')throw new CursorReportOnly();
        return twitch.upsert({evidence:request.evidence});
    }
  }};
}
