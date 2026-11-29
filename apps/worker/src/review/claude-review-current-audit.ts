import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {captureClaudeData,type createClaudeMessages} from './claude-messages';
import {claudeUsageMicroUsd} from './claude-review-budget';
import type {ClaudeLifecycleOriginal} from './claude-review-lifecycle';
import type {ClaudeRemovalEvidence} from './claude-review-removal';

export interface ClaudeCurrentAuditContext {processNonce:string;commit:string;profileHash:string;schemaHash:string;snapshotId:string;catalogHash:string;workerId:string;generation:string;sourceHash:string}
export interface ClaudeCurrentAuditChunk {readonly event:'claude_current_acceptance_audit';readonly protocol:'claude-current-audit-v1';readonly processNonce:string;readonly artifactHash:string;readonly artifactBytes:number;readonly chunkIndex:number;readonly chunkCount:number;readonly encoding:'base64';readonly data:string}
export type ClaudeCurrentAuditSink=(chunk:Readonly<ClaudeCurrentAuditChunk>)=>void;
export interface ClaudeCurrentAuditSummary {readonly state:'waiting'|'emitted'|'unavailable';readonly captureComplete:boolean;readonly reason:string;readonly retainedBytes?:number;readonly artifactHash?:string;readonly artifactBytes?:number;readonly chunks?:number}
export interface ClaudeCurrentAuditTerminal {original?:ClaudeLifecycleOriginal;outcome:'known'|'unknown'|'denied';budgetFinish?:unknown;nativeFinish?:unknown;pending:number;inhibited:boolean}
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
// Reserve 192 bytes for the daemon's fixed structured logger envelope.
const maximumRaw=1026000,chunkBytes=5700,maximumChunks=180,maximumLine=8000;
const tuple=['runId','kernelRunId','ownerId','workerId','role','generation','sourceHash','deadlineMs'] as const;
const reservationKeys=[...tuple,'attemptId','requestHash','requestBytes','imageCount','imageBytes','imageHash','maxTokens','model','effort','status','day','startedMs','reservedMicroUsd'] as const;
type Transport=Pick<ReturnType<typeof createClaudeMessages>,'attemptEvidence'|'attemptBillingEvidence'|'attemptExecution'>;
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const status=(v:unknown,s:string)=>object(v)&&v.status===s;

/** Private once-current host custody only. A log artifact is not a native ACK,
 * authenticated delivery, editorial verdict or qualification certificate.
 * Capture/sink failures never throw into the original writer/finish path. */
export function createClaudeCurrentAudit(options:{context:ClaudeCurrentAuditContext;sink?:ClaudeCurrentAuditSink}){
 const context=captureClaudeData(options.context),sink=options.sink;
 const attempts=new Map<string,Readonly<Record<string,unknown>>>(),events:Readonly<{kind:string;data:unknown}>[]=[],removalPairs=new Map<string,unknown>();
 let selected:Record<string,unknown>|undefined,admission:unknown,claim:unknown,lifecycleFinish:unknown,reason='',final:ClaudeCurrentAuditSummary|undefined,retainedBytes=Buffer.byteLength(JSON.stringify(context))+128;
 const retain=<T>(value:T):T=>{const copy=captureClaudeData(value),bytes=Buffer.byteLength(JSON.stringify(copy))+128;if(retainedBytes+bytes>950000)throw Error('artifact_oversized');retainedBytes+=bytes;return copy;};
 const safe=(work:()=>void)=>{if(final||reason)return;try{work();}catch(error){reason=error instanceof Error&&error.message==='artifact_oversized'?'artifact_oversized':'capture_invalid_or_oversized';}};
 const event=(kind:string,data:unknown)=>safe(()=>{if(events.length>=256)throw Error();events.push(retain({kind,data}));});
 const authority=()=>selected?{runId:selected.logicalRunId,kernelRunId:selected.kernelRunId,ownerId:selected.ownerId,workerId:context.workerId,role:'batch',generation:context.generation,sourceHash:context.sourceHash,deadlineMs:selected.deadlineMs}:undefined;
 return Object.freeze({
  selected(value:unknown){safe(()=>{if(selected||!object(value))throw Error();selected=retain(value);});},
  admitted(value:unknown){safe(()=>{if(admission||!selected||!object(value)||value.status!=='admitted'||value.runId!==selected.logicalRunId||value.role!=='batch'||value.deadlineMs!==selected.deadlineMs)throw Error();admission=retain(value);});},
  claimed(original:ClaudeLifecycleOriginal,value:unknown){safe(()=>{
   if(claim||!selected||!object(value)||value.status!=='claimed'||value.runId!==selected.kernelRunId||value.ownerId!==selected.ownerId||value.leaseUntil!==selected.deadlineMs||original.logicalRunId!==selected.logicalRunId||original.runId!==selected.kernelRunId||original.ownerId!==selected.ownerId||original.deadlineMs!==selected.deadlineMs||!Array.isArray(value.records)||!Array.isArray(selected.scopes)||value.records.length!==selected.scopes.length||value.records.some(r=>!object(r)||r.phase_advanced!==false||!(selected!.scopes as Record<string,unknown>[]).some(s=>s.streamId===r.stream_id&&s.phase===r.phase&&s.hostRevision===r.host_revision)))throw Error();
   claim=retain({original,receipt:value});
  });},
  attempt(attemptId:string,transport:Transport){safe(()=>{
   const billing=transport.attemptBillingEvidence(attemptId),proof=transport.attemptEvidence(attemptId),execution=transport.attemptExecution(attemptId),a=authority();
   if(!execution?.dispatched)return;
   if(!a||!billing||billing.attemptId!==attemptId||billing.reservation.attemptId!==attemptId||tuple.some(k=>billing.reservation[k]!==a[k])||billing.reservation.requestHash!==sha(billing.requestBody)||billing.reservation.requestBytes!==Buffer.byteLength(billing.requestBody)||claudeUsageMicroUsd(billing.usage)!==billing.actualMicroUsd)throw Error();
   if(proof&&(proof.attemptId!==attemptId||proof.requestBody!==billing.requestBody||proof.actualMicroUsd!==billing.actualMicroUsd||!isDeepStrictEqual(proof.reservation,billing.reservation)||!isDeepStrictEqual(proof.response.usage,billing.usage)))throw Error();
   // Classify the actual settled blind request, independently of the observer.
   // A missing pairing must not become complete merely because billing settled.
   const body=JSON.parse(billing.requestBody);let independentRemovalExpected=false;
   if(Array.isArray(body.tools)&&body.tools.length===0&&body.messages?.length===1&&body.messages[0]?.role==='user'&&body.messages[0]?.content?.length===1&&body.messages[0].content[0]?.type==='text'){
    try{const input=JSON.parse(body.messages[0].content[0].text);independentRemovalExpected=object(input)&&Object.keys(input).sort().join(',')==='fresh_evidence_hash,fresh_packet,proposal,proposal_hash'&&typeof input.proposal_hash==='string'&&/^[a-f0-9]{64}$/.test(input.proposal_hash)&&typeof input.fresh_evidence_hash==='string'&&/^[a-f0-9]{64}$/.test(input.fresh_evidence_hash)&&object(input.proposal)&&object(input.fresh_packet);}catch{/* Ordinary source text is not a blind packet. */}
   }
   const r=billing.reservation,reservation=Object.fromEntries(reservationKeys.map(k=>[k,r[k]]));
   const value=captureClaudeData({attemptId,reservation,requestHash:r.requestHash,requestBytes:r.requestBytes,usage:billing.usage,actualMicroUsd:billing.actualMicroUsd,semanticAvailable:!!proof,independentRemovalExpected,responseHash:proof?sha(JSON.stringify(proof.response)):null,stopReason:proof?.response.stopReason??null,toolProposals:proof?.response.content.filter(b=>b.type==='tool_use')??[]});
   const old=attempts.get(attemptId);if(old){if(!isDeepStrictEqual(old,value))throw Error();return;}if(attempts.size>=8)throw Error();attempts.set(attemptId,retain(value));
  });},
  removal(source:Readonly<ClaudeRemovalEvidence>){safe(()=>{
   const e=captureClaudeData(source),first=attempts.get(e.firstAttemptId),second=attempts.get(e.second.attemptId),a=authority();
   if(!a||!first||!second||second.independentRemovalExpected!==true||e.first.attemptId!==e.firstAttemptId||e.firstAttemptId===e.second.attemptId||tuple.some(k=>e.second.reservation[k]!==a[k]||e.first.reservation[k]!==a[k])||e.proposalHash!==sha(JSON.stringify(e.proposal))||e.freshEvidenceHash!==sha(JSON.stringify(e.packet))||e.second.reservation.requestHash!==sha(e.second.requestBody)||second.responseHash!==sha(JSON.stringify(e.second.response))||first.responseHash!==sha(JSON.stringify(e.first.response)))throw Error();
   const uses=e.first.response.content.filter(b=>b.type==='tool_use'&&b.id===e.toolUseId);if(uses.length!==1||uses[0]!.name!=='review_collaborator'||!isDeepStrictEqual(uses[0]!.input,e.proposal))throw Error();
   const body=JSON.parse(e.second.requestBody),{reason:_reason,...blind}=e.proposal;
   if(JSON.stringify(body)!==e.second.requestBody||!isDeepStrictEqual(body.tools,[])||body.messages?.length!==1||body.messages[0]?.role!=='user'||body.messages[0]?.content?.length!==1||!isDeepStrictEqual(JSON.parse(body.messages[0].content[0].text),{proposal_hash:e.proposalHash,fresh_evidence_hash:e.freshEvidenceHash,proposal:blind,fresh_packet:e.packet}))throw Error();
   if(!['confirmed','disagreed','malformed','hash_mismatch','unsupported'].includes(e.disposition)||!object(e.result)||e.result.secondAttemptId!==e.second.attemptId||e.result.proposalHash!==e.proposalHash||e.result.freshEvidenceHash!==e.freshEvidenceHash||e.result.status!==(e.disposition==='confirmed'?'approved':'pending'))throw Error();
   // Retain the authenticated normalized response verbatim even if its inner
   // text cannot be parsed. The private observer's disposition is observational.
   const pair={firstAttemptId:e.firstAttemptId,toolUseId:e.toolUseId,proposal:e.proposal,packet:e.packet,proposalHash:e.proposalHash,freshEvidenceHash:e.freshEvidenceHash,answer:e.answer,disposition:e.disposition,result:e.result,second:{attemptId:e.second.attemptId,requestBody:e.second.requestBody,reservation:second.reservation,actualMicroUsd:e.second.actualMicroUsd,response:e.second.response}};
   const old=removalPairs.get(e.second.attemptId);if(old){if(!isDeepStrictEqual(old,pair))throw Error();return;}
   if(events.length>=256)throw Error();const captured=retain({kind:'independent_removal',data:pair});events.push(captured);removalPairs.set(e.second.attemptId,captured.data);
  });},
  event,
  lifecycleFinished(value:unknown){safe(()=>{lifecycleFinish=retain(value);});},
  finish(terminal:ClaudeCurrentAuditTerminal):ClaudeCurrentAuditSummary{
   if(final)return final;
   if(terminal.outcome!=='known'||terminal.pending!==0||terminal.inhibited||!status(terminal.budgetFinish,'ended')||!status(terminal.nativeFinish,'closed'))return final=Object.freeze({state:'unavailable',captureComplete:false,reason:'original_not_known_OFF'});
   try{
    if(reason==='artifact_oversized')throw Error('artifact_oversized');
    const complete=!reason&&selected&&status(admission,'admitted')&&object(claim)&&status(claim.receipt,'claimed')&&isDeepStrictEqual(claim.original,terminal.original)&&status(lifecycleFinish,'recorded')&&terminal.outcome==='known'&&terminal.pending===0&&!terminal.inhibited&&status(terminal.budgetFinish,'ended')&&status(terminal.nativeFinish,'closed')&&attempts.size>0&&[...attempts.values()].every(a=>a.semanticAvailable===true&&(!a.independentRemovalExpected||removalPairs.has(String(a.attemptId))));
    const artifact=captureClaudeData({protocol:'claude-current-audit-v1',qualificationGranted:false,context,selected:selected??null,admission:admission??null,claim:claim??null,attempts:[...attempts.values()],events,observations:{independentRemoval:events.filter(e=>e.kind==='independent_removal').length,corrections:events.filter(e=>e.kind==='correction').length},lifecycleFinish:lifecycleFinish??null,terminal,captureComplete:!!complete,incompleteReason:reason||(!complete?'original_or_evidence_incomplete':null)});
    const raw=Buffer.from(JSON.stringify(artifact)),count=Math.ceil(raw.length/chunkBytes);if(raw.length>maximumRaw||count>maximumChunks)throw Error('artifact_oversized');
    if(!sink)throw Error('private_sink_missing');
    const hash=sha(raw.toString('utf8')),chunks:Readonly<ClaudeCurrentAuditChunk>[]=[];
    for(let n=0;n<count;n++){
     const chunk=captureClaudeData({event:'claude_current_acceptance_audit' as const,protocol:'claude-current-audit-v1' as const,processNonce:context.processNonce,artifactHash:hash,artifactBytes:raw.length,chunkIndex:n,chunkCount:count,encoding:'base64' as const,data:raw.subarray(n*chunkBytes,(n+1)*chunkBytes).toString('base64')});
     if(Buffer.byteLength(JSON.stringify(chunk))>maximumLine)throw Error('line_oversized');chunks.push(chunk);
    }
    // Publish ownership before invoking even a synchronous reentrant sink.
    final=Object.freeze({state:'waiting',captureComplete:false,reason:'publishing'});
    for(const chunk of chunks)sink(chunk);
    return final=Object.freeze({state:'emitted',captureComplete:!!complete,reason:complete?'captured_known_OFF':'original_or_evidence_incomplete',artifactHash:hash,artifactBytes:raw.length,chunks:count});
   }catch(error){return final=Object.freeze({state:'unavailable',captureComplete:false,reason:error instanceof Error&&['artifact_oversized','private_sink_missing','line_oversized'].includes(error.message)?error.message:'private_sink_or_capture_failed'});}
  },
  summary:():ClaudeCurrentAuditSummary=>final??Object.freeze({state:'waiting',captureComplete:false,reason:reason||'original_pending',retainedBytes}),
 });
}
