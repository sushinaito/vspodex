import {createHash} from 'node:crypto';
import {captureClaudeData,type ClaudeResponse} from './claude-messages';
import type {ClaudeLifecycleCase} from './claude-review-lifecycle';

export interface ClaudeCollabSource {ref:string;stream_id:string;kind:'evidence'|'identity'|'snapshot'|'reverse';capturedAtMs:number;acquisitionSeq:number;data:unknown}
export interface ClaudeCollabCorrection {stream_id:string;raw_name:string;intended:unknown;ack:unknown;readback:unknown;readbackStatus?:{status:'outstanding'|'known_deferred'|'unknown'|'received';reason?:string}}
export interface ClaudeCollabBlocker {stream_id:string;reason:string}
export interface ClaudeCollabCaseReport {streamId:string;phase:'scheduled'|'live';hostRevision:string;outcome:'complete'|'pending';reason:string;report:string;fullReviewComplete:false}
const object=(x:unknown):x is Record<string,any>=>!!x&&typeof x==='object'&&!Array.isArray(x);
const exact=(x:Record<string,unknown>,keys:string)=>Object.keys(x).sort().join(',')===keys;
const uuid=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const bytes=(s:string)=>Buffer.byteLength(s,'utf8');
const text=(x:unknown,max:number)=>typeof x==='string'&&x.length>0&&bytes(x)<=max;
const canonical=(x:unknown):string=>JSON.stringify(Array.isArray(x)?x.map(y=>JSON.parse(canonical(y))):object(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,JSON.parse(canonical(x[k]))])):x);
const sha=(x:unknown)=>createHash('sha256').update(canonical(x)).digest('hex');
const refs=(x:unknown,max=64):x is string[]=>Array.isArray(x)&&x.length<=max&&x.every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v))&&new Set(x).size===x.length;
const caseKey=(x:{stream_id:string;phase:string})=>x.stream_id+':'+x.phase;
const boundedUtf8=(value:string,max:number)=>{let result='',size=0;for(const point of value){const count=bytes(point);if(size+count>max)break;result+=point;size+=count;}return result;};
const correctionJournalLimit=6144;
const narrowLink=(value:unknown)=>object(value)?{matched_channel_id:value.matched_channel_id??null,external_streamer_id:value.external_streamer_id??null,review_status:value.review_status}:value;
const minimalCorrection=(correction:ClaudeCollabCorrection)=>({
 stream_id:correction.stream_id,raw_name:correction.raw_name,intended:narrowLink(correction.intended),
 ack:object(correction.ack)?{status:correction.ack.status,changed:correction.ack.changed}:correction.ack,
 readback:object(correction.readback)?{host_revision:correction.readback.host_revision,collaborator:narrowLink(correction.readback.collaborator)}:correction.readback,
 ...(correction.readbackStatus?{readbackStatus:{status:correction.readbackStatus.status,...(correction.readbackStatus.reason?{reason:boundedUtf8(correction.readbackStatus.reason,128)}:{})}}:{}),
});
/** Reserve the maximum narrow ACK/readback record before the editorial call.
 * This bounds audit storage, independently of model prose/source receipts. */
export function canRetainClaudeCorrectionAudit(corrections:readonly ClaudeCollabCorrection[],proposal:Pick<ClaudeCollabCorrection,'stream_id'|'raw_name'|'intended'>):boolean{
 const intended=narrowLink(proposal.intended),reserved={...proposal,intended,ack:{status:'already_linked',changed:1},readback:{host_revision:'f'.repeat(32),collaborator:intended},readbackStatus:{status:'known_deferred' as const,reason:'\u0000'.repeat(128)}};
 return bytes(JSON.stringify([...corrections.map(minimalCorrection),minimalCorrection(reserved)]))<=correctionJournalLimit;
}

/** This validates accounting/receipt coverage, not semantic model truth. The
 * comparison and finite pilot qualify perception. Full-review finish is always
 * false: collaborator-only records never clear unrelated sweep obligations. */
export function assessClaudeCollabReport(options:{records:readonly ClaudeLifecycleCase[];response:ClaudeResponse|null;sources:readonly ClaudeCollabSource[];corrections:readonly ClaudeCollabCorrection[];blockers:readonly ClaudeCollabBlocker[]}):readonly ClaudeCollabCaseReport[]{
 const captured=captureClaudeData(options),records=captured.records;
 if(!Array.isArray(records)||records.length<1||records.length>8||new Set(records.map(caseKey)).size!==records.length)throw Error('Unknown original collaborator scope');
 const sourceOrderValid=captured.sources.length<=64&&captured.sources.every(s=>Number.isSafeInteger(s.acquisitionSeq)&&s.acquisitionSeq>0&&s.acquisitionSeq<=64&&typeof s.ref==='string'&&/^[a-f0-9]{64}$/.test(s.ref))&&new Set(captured.sources.map(s=>s.acquisitionSeq)).size===captured.sources.length&&new Set(captured.sources.map(s=>s.ref)).size===captured.sources.length;
 let cases:Record<string,any>[]|undefined;
 try{
  const r=captured.response;if(r?.status!=='response'||r.stopReason!=='end_turn')throw Error();
  const texts=r.content.filter(b=>b.type==='text');if(texts.length!==1||typeof texts[0]!.text!=='string'||bytes(texts[0]!.text)>65536)throw Error();
  const raw=texts[0]!.text.trim(),decoded:unknown=JSON.parse(raw);
  if(!object(decoded)||!exact(decoded,'cases,protocol')||decoded.protocol!=='claude-collab-v0-report'||JSON.stringify(decoded)!==raw||!Array.isArray(decoded.cases)||decoded.cases.length!==records.length)throw Error();
  const values=decoded.cases;if(values.some(x=>!object(x))||new Set(values.map(caseKey)).size!==values.length||values.some(x=>!records.some(o=>caseKey(o)===caseKey(x)&&o.host_revision===x.host_revision)))throw Error();
  cases=values;
 }catch{/* An answer/refusal/malformed report is pending, never a finish. */}
 return Object.freeze(records.map(original=>{
  const sources=captured.sources.filter(s=>s.stream_id===original.stream_id),byRef=new Map(sources.map(s=>[s.ref,s])),corrections=captured.corrections.filter(c=>c.stream_id===original.stream_id),blockers=captured.blockers.filter(b=>b.stream_id===original.stream_id);
  const latestSnapshotFor=(raw_name:string)=>sources.filter(s=>s.kind==='snapshot'&&object(s.data)&&s.data.raw_name===raw_name).reduce<ClaudeCollabSource|undefined>((latest,source)=>!latest||source.acquisitionSeq>latest.acquisitionSeq?source:latest,undefined);
  const value=cases?.find(v=>v.stream_id+':'+v.phase===caseKey(original));let outcome:'complete'|'pending'='pending',reason='missing_or_invalid_collaborator_report';
  try{
   if(!sourceOrderValid)throw Error();
   if(!value||!exact(value,'evidence_refs,host_revision,participation_resolved,partners,phase,reason,status,stream_id,unresolved')||bytes(JSON.stringify(value))>8192||!text(value.reason,400)||!['accounted','pending'].includes(value.status)||typeof value.participation_resolved!=='boolean'||!refs(value.evidence_refs)||!Array.isArray(value.partners)||value.partners.length>32||!Array.isArray(value.unresolved)||value.unresolved.length>32||value.unresolved.some((x:unknown)=>!text(x,200)))throw Error();
   reason=value.reason;
   if(value.status!=='accounted'||!value.participation_resolved||value.unresolved.length||blockers.length)throw Error();
   if(value.evidence_refs.some((ref:string)=>!byRef.has(ref))||!value.evidence_refs.some((ref:string)=>{const s=byRef.get(ref);return s?.kind==='evidence'&&object(s.data)&&s.data.phase===original.phase&&s.data.host_revision===original.host_revision;})||!value.evidence_refs.some((ref:string)=>byRef.get(ref)?.kind==='snapshot'&&object(byRef.get(ref)?.data)&&(byRef.get(ref)!.data as Record<string,unknown>).host_revision===original.host_revision))throw Error();
   const names=new Set<string>();
   for(const partner of value.partners){
    if(!object(partner)||!exact(partner,'decision,identity_id,identity_refs,participation_refs,raw_name,reason')||!text(partner.raw_name,100)||names.has(partner.raw_name)||!['approve','reject','pending','keep'].includes(partner.decision)||partner.identity_id!==null&&(typeof partner.identity_id!=='string'||!uuid.test(partner.identity_id))||!text(partner.reason,400)||!refs(partner.identity_refs)||!refs(partner.participation_refs))throw Error();
    names.add(partner.raw_name);
    if(partner.decision==='pending'||!partner.identity_id||!partner.identity_refs.length||!partner.participation_refs.length||partner.identity_refs.some((ref:string)=>byRef.get(ref)?.kind!=='identity')||partner.participation_refs.some((ref:string)=>!byRef.has(ref)||!['evidence','reverse'].includes(byRef.get(ref)!.kind)))throw Error();
    if(!partner.identity_refs.some((ref:string)=>{const data=byRef.get(ref)?.data;return object(data)&&data.ambiguous!==true&&Array.isArray(data.matches)&&data.matches.some(match=>object(match)&&match.id===partner.identity_id);}))throw Error();
    const latestSnapshot=latestSnapshotFor(partner.raw_name);
    if(latestSnapshot&&object(latestSnapshot.data)&&latestSnapshot.data.host_revision!==original.host_revision)throw Error();
    const chips=sources.flatMap(s=>s.kind==='evidence'&&object(s.data)&&Array.isArray(s.data.chips)?s.data.chips:[]);
    const effective=latestSnapshot&&object(latestSnapshot.data)?latestSnapshot.data.collaborator:chips.find(chip=>object(chip)&&chip.raw_name===partner.raw_name);
    if(!object(effective)||(effective.matched_channel_id??effective.external_streamer_id)!==partner.identity_id||effective.review_status!==(partner.decision==='reject'?'rejected':'approved'))throw Error();
   }
   for(const source of sources){if(source.kind!=='evidence'||!object(source.data))continue;const chips=source.data.chips;if(source.data.chips_truncated!==false||!Array.isArray(chips)||chips.some(chip=>!object(chip)||typeof chip.raw_name!=='string'||!names.has(chip.raw_name)))throw Error();}
   for(const correction of corrections){
    if(!object(correction.ack)||!['applied','unchanged','already_linked'].includes(correction.ack.status)||correction.ack.changed!==(correction.ack.status==='applied'?1:0)||!object(correction.readback)||correction.readback.host_revision!==original.host_revision||canonical(correction.readback.collaborator)!==canonical(correction.intended))throw Error();
   }
   for(const correction of new Map(corrections.map(c=>[c.raw_name,c])).values()){
    const latest=latestSnapshotFor(correction.raw_name);
    if(!latest||!object(latest.data)||latest.data.host_revision!==original.host_revision||canonical(latest.data.collaborator)!==canonical(correction.intended))throw Error();
   }
   outcome='complete';
  }catch{if(blockers.length)reason=blockers.map(b=>b.reason).join('; ');else if(value)reason='incomplete_evidence_or_readback: '+String(value.reason??'invalid');}
  reason=boundedUtf8(reason,400);
  const receipts=sources.map(s=>({ref:s.ref,kind:s.kind,captured_at_ms:s.capturedAtMs,acquisition_seq:s.acquisitionSeq,digest:sha(s.data)}));
  let report=JSON.stringify({protocol:'claude-collab-v0-accounting',original,outcome,reason,full_review_complete:false,model_case:value??null,source_receipts:receipts,corrections,blockers});
  if(bytes(report)>8192){outcome='pending';reason='collaborator_report_limit';report=JSON.stringify({protocol:'claude-collab-v0-accounting',original,outcome,reason,full_review_complete:false,corrections:corrections.map(minimalCorrection),correction_count:corrections.length,source_receipt_count:receipts.length,source_receipt_digest:sha(receipts),model_case_digest:sha(value??null),blocked_count:blockers.length});}
  if(bytes(report)>8192)throw Error('Unretained correction audit');
  return Object.freeze({streamId:original.stream_id,phase:original.phase,hostRevision:original.host_revision,outcome,reason,report,fullReviewComplete:false as const});
 }));
}
