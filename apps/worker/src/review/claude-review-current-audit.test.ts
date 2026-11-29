import {expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {createClaudeMessages} from './claude-messages';
import {claudeUsageMicroUsd,type ClaudeBudgetRequest} from './claude-review-budget';
import {createClaudeRemovalCheck} from './claude-review-removal';
const implementation:Record<string,any>=await import(/* @vite-ignore */ './'+'claude-review-current-audit').catch(()=>({}));
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
const wall=Date.parse('2026-10-08T04:00:00Z');
const usage={input_tokens:100,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:20,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}};
const authority={runId:id(1),kernelRunId:id(2),ownerId:id(3),workerId:id(4),role:'batch' as const,generation:'a'.repeat(32),sourceHash:'b'.repeat(64),deadlineMs:wall+240000};
const context={processNonce:id(5),commit:'c'.repeat(40),profileHash:'d'.repeat(64),schemaHash:'e'.repeat(64),snapshotId:'fixture',catalogHash:'f'.repeat(64),workerId:authority.workerId,generation:authority.generation,sourceHash:authority.sourceHash};
async function attempt(){
 const client=createClaudeMessages({enabled:true,apiKey:'NEVER-EXPORT-API-KEY',authority,now:()=>wall,mono:()=>0,ledger:{reserve:async(request)=>({...request as ClaudeBudgetRequest,status:'admitted',day:'2026-10-08',startedMs:wall,reservedMicroUsd:4040960}),settle:async(_r,u)=>({status:'settled',actualMicroUsd:claudeUsageMicroUsd(u)!})},fetchImpl:async()=>new Response(JSON.stringify({id:'msg_fixture',type:'message',role:'assistant',model:'claude-sonnet-5-5',stop_reason:'end_turn',content:[{type:'text',text:'Actual normalized answer'}],usage}),{headers:{'content-type':'application/json'}})});
 await client.send({attemptId:id(6),system:[{type:'text',text:'OMIT-REPEATED-FIRST-SYSTEM'}],tools:[],messages:[{role:'user',content:[{type:'text',text:'Original first history'}]}]});
 return client;
}
function seed(a:any){
 const original={logicalRunId:authority.runId,runId:authority.kernelRunId,ownerId:authority.ownerId,deadlineMs:authority.deadlineMs};
 const scopes=[{streamId:id(7),phase:'live',hostRevision:'1'.repeat(32)}];
 a.selected({status:'ready',logicalRunId:authority.runId,kernelRunId:authority.kernelRunId,ownerId:authority.ownerId,deadlineMs:authority.deadlineMs,scopes,intentHash:'2'.repeat(64),sealReceiptHash:'3'.repeat(64)});
 a.admitted({status:'admitted',runId:authority.runId,role:'batch',startedMs:wall,deadlineMs:authority.deadlineMs});
 a.claimed(original,{status:'claimed',runId:authority.kernelRunId,ownerId:authority.ownerId,leaseUntil:authority.deadlineMs,records:[{stream_id:id(7),phase:'live',host_revision:'1'.repeat(32),phase_advanced:false}]});
 a.lifecycleFinished({status:'recorded'});
 return original;
}
const decode=(lines:any[])=>JSON.parse(Buffer.concat(lines.map(line=>Buffer.from(line.data,'base64'))).toString('utf8'));
it('exports one immutable current original with genuine settled transport billing, compact first proof and known native OFF',async()=>{
 const lines:any[]=[],a=implementation.createClaudeCurrentAudit({context,sink:(line:any)=>lines.push(line)}),original=seed(a),client=await attempt();
 a.attempt(id(6),client);a.attempt(id(6),client);
 const receipt=a.finish({original,outcome:'known',budgetFinish:{status:'ended'},nativeFinish:{status:'closed'},pending:0,inhibited:false});
 expect(receipt).toMatchObject({state:'emitted',captureComplete:true});expect(lines.length).toBeGreaterThan(0);
 const raw=JSON.stringify(lines);expect(raw).not.toContain('NEVER-EXPORT-API-KEY');expect(raw).not.toContain('authorization');
 const artifact=decode(lines);expect(artifact.context).toEqual(context);expect(artifact.qualificationGranted).toBe(false);expect(artifact.attempts).toHaveLength(1);
 expect(artifact.attempts[0]).toMatchObject({attemptId:id(6),requestHash:client.attemptEvidence(id(6))!.reservation.requestHash,actualMicroUsd:400,responseHash:sha(JSON.stringify(client.attemptEvidence(id(6))!.response))});
 expect(JSON.stringify(artifact)).not.toContain('OMIT-REPEATED-FIRST-SYSTEM');expect(artifact.attempts[0]).not.toHaveProperty('requestBody');
 expect(lines.every(line=>Buffer.byteLength(JSON.stringify(line))<=8192)).toBe(true);expect(lines.length).toBeLessThanOrEqual(180);
 expect(lines[0].artifactHash).toBe(sha(JSON.stringify(artifact)));expect(Object.isFrozen(lines[0])).toBe(true);
 expect(a.finish({original,outcome:'unknown',budgetFinish:{status:'retained'},nativeFinish:{status:'retained'},pending:1,inhibited:true})).toBe(receipt);expect(lines).toHaveLength(receipt.chunks);
});
it('keeps mismatched original claim ownership incomplete despite a known OFF and genuine settled attempt',async()=>{
 const lines:any[]=[],a=implementation.createClaudeCurrentAudit({context,sink:(line:any)=>lines.push(line)}),original=seed(a),client=await attempt();
 // A second contradictory claim cannot replace the captured original.
 a.claimed({...original,ownerId:id(90)},{status:'claimed',runId:original.runId,ownerId:id(90),leaseUntil:original.deadlineMs,records:[]});
 a.attempt(id(6),client);
 expect(a.finish({original,outcome:'known',budgetFinish:{status:'ended'},nativeFinish:{status:'closed'},pending:0,inhibited:false}).captureComplete).toBe(false);
});
it('captures actual blind second packet/proof and its first proposal through a trusted observer without changing its permit',async()=>{
 const lines:any[]=[],a=implementation.createClaudeCurrentAudit({context,sink:(line:any)=>lines.push(line)}),original=seed(a);
 const p={stream_id:id(7),host_revision:'1'.repeat(32),raw_name:'Guest',reason:'FIRST-REASON-ONLY',expected:{matched_channel_id:id(8),external_streamer_id:null,review_status:'approved' as const},value:{matched_channel_id:null,external_streamer_id:null,review_status:'rejected' as const}};
 const bodies:string[]=[];
 const client=createClaudeMessages({enabled:true,apiKey:'NEVER-EXPORT-API-KEY',authority,now:()=>wall,mono:()=>0,ledger:{reserve:async(request)=>({...request as ClaudeBudgetRequest,status:'admitted',day:'2026-10-08',startedMs:wall,reservedMicroUsd:4040960}),settle:async(_r,u)=>({status:'settled',actualMicroUsd:claudeUsageMicroUsd(u)!})},fetchImpl:async(_url,options)=>{
  const body=String(options?.body);bodies.push(body);const input=bodies.length===2?JSON.parse(JSON.parse(body).messages[0].content[0].text):null;
  return new Response(JSON.stringify({id:'msg_fixture',type:'message',role:'assistant',model:'claude-sonnet-5-5',stop_reason:input?'end_turn':'tool_use',content:input?[{type:'text',text:JSON.stringify({confirm:true,proposal_hash:input.proposal_hash,fresh_evidence_hash:input.fresh_evidence_hash,reason:'Actual fresh host excludes participation.'})}]:[{type:'tool_use',id:'remove',name:'review_collaborator',input:p}],usage}),{headers:{'content-type':'application/json'}});
 }});
 await client.send({attemptId:id(6),system:[{type:'text',text:'OMIT-REPEATED-FIRST-SYSTEM'}],tools:[],messages:[{role:'user',content:[{type:'text',text:'Original history'}]}]});a.attempt(id(6),client);
 let captures=0;
 const removal=createClaudeRemovalCheck({authority,transport:client,now:()=>wall,mono:()=>0,monotonicDeadline:240000,system:'Independent policy',freshEvidence:async()=>({authority,stream_id:p.stream_id,host_revision:p.host_revision,raw_name:p.raw_name,captured_at_ms:wall,snapshot:{host_revision:p.host_revision,collaborator:p.expected},evidence:{stream_id:p.stream_id,host_revision:p.host_revision,title:'Guest asset credits'},identities:[{id:id(8),review_status:'approved'}]}),onEvidence:(e:any)=>{captures++;a.attempt(e.second.attemptId,client);a.removal(e);throw Error('observer cannot alter approval');}} as any);
 const result=await removal.verify({firstAttemptId:id(6),toolUseId:'remove',proposal:p});expect(result.status).toBe('approved');expect(removal.consume(result,p)).toBe(true);expect(captures).toBe(1);
 const r=a.finish({original,outcome:'known',budgetFinish:{status:'ended'},nativeFinish:{status:'closed'},pending:0,inhibited:false});expect(r.captureComplete).toBe(true);
 const artifact=decode(lines),second=artifact.events.find((e:any)=>e.kind==='independent_removal').data;
 expect(second.firstAttemptId).toBe(id(6));expect(second.toolUseId).toBe('remove');expect(second.proposal).toEqual(p);expect(second.second.requestBody).toBe(bodies[1]);expect(second.second.requestBody).not.toContain(p.reason);expect(second.second.requestBody).not.toContain('Original history');
 expect(second.freshEvidenceHash).toBe(sha(JSON.stringify(second.packet)));expect(second.second.response.content[0].text).toContain(second.freshEvidenceHash);expect(JSON.stringify(artifact)).not.toContain('NEVER-EXPORT-API-KEY');
});
it('refuses a first claimed receipt from a different owner rather than treating status text as original custody',async()=>{
 const lines:any[]=[],a=implementation.createClaudeCurrentAudit({context,sink:(line:any)=>lines.push(line)}),original={logicalRunId:authority.runId,runId:authority.kernelRunId,ownerId:authority.ownerId,deadlineMs:authority.deadlineMs};
 a.selected({status:'ready',logicalRunId:authority.runId,kernelRunId:authority.kernelRunId,ownerId:authority.ownerId,deadlineMs:authority.deadlineMs,scopes:[{streamId:id(7),phase:'live',hostRevision:'1'.repeat(32)}],intentHash:'2'.repeat(64),sealReceiptHash:'3'.repeat(64)});
 a.admitted({status:'admitted',runId:authority.runId,role:'batch',startedMs:wall,deadlineMs:authority.deadlineMs});
 a.claimed(original,{status:'claimed',runId:authority.kernelRunId,ownerId:id(99),leaseUntil:authority.deadlineMs,records:[{stream_id:id(7),phase:'live',host_revision:'1'.repeat(32),phase_advanced:false}]});a.lifecycleFinished({status:'recorded'});a.attempt(id(6),await attempt());
 expect(a.finish({original,outcome:'known',budgetFinish:{status:'ended'},nativeFinish:{status:'closed'},pending:0,inhibited:false}).captureComplete).toBe(false);
});
it('keeps missing, unknown, unsupported, oversized and failed private delivery explicitly incomplete without throwing',async()=>{
 for(const fault of ['missing','unknown','pending','oversize','sink','binding','unsupported']){
  const lines:any[]=[],a=implementation.createClaudeCurrentAudit({context,sink:(line:any)=>{if(fault==='sink')throw Error('private log unavailable');lines.push(line);}}),original=seed(a),client=await attempt();
  if(fault!=='missing')a.attempt(id(6),fault==='binding'?{...client,attemptBillingEvidence:(key:string)=>({...client.attemptBillingEvidence(key)!,actualMicroUsd:999})}:fault==='unsupported'?{...client,attemptEvidence:()=>null}:client);
  if(fault==='oversize')a.event('source',{text:'x'.repeat(1026000)});
  const r=a.finish({original,outcome:fault==='unknown'?'unknown':'known',budgetFinish:{status:'ended'},nativeFinish:{status:'closed'},pending:fault==='pending'?1:0,inhibited:fault==='unknown'});
  expect(r.captureComplete).toBe(false);if(fault==='sink'||fault==='oversize')expect(r.state).toBe('unavailable');
  if(lines.length){const artifact=decode(lines);expect(artifact.qualificationGranted).toBe(false);expect(artifact.captureComplete).toBe(false);if(fault==='unsupported')expect(artifact.attempts[0].actualMicroUsd).toBe(400);}
 }
});
it('owns publishing before a synchronous sink can reenter finish or add evidence',async()=>{
 const lines:any[]=[],nested:any[]=[],client=await attempt();let a:any,terminal:any;
 a=implementation.createClaudeCurrentAudit({context,sink:(line:any)=>{lines.push(line);if(lines.length===1){a.event('forged_late_source',{value:'MUST-NOT-BE-ADOPTED'});nested.push(a.finish(terminal));}}});
 const original=seed(a);a.attempt(id(6),client);terminal={original,outcome:'known',budgetFinish:{status:'ended'},nativeFinish:{status:'closed'},pending:0,inhibited:false};
 const r=a.finish(terminal);expect(lines).toHaveLength(r.chunks);expect(nested[0]).toMatchObject({captureComplete:false,reason:'publishing'});expect(JSON.stringify(decode(lines))).not.toContain('MUST-NOT-BE-ADOPTED');expect(a.finish(terminal)).toBe(r);
});
it('never exports pending or unknown original work as if the original native known OFF had completed',async()=>{
 for(const fault of ['unknown','pending','native','budget']){
  const lines:any[]=[],a=implementation.createClaudeCurrentAudit({context,sink:(line:any)=>lines.push(line)}),original=seed(a);a.attempt(id(6),await attempt());
  const receipt=a.finish({original,outcome:fault==='unknown'?'unknown':'known',budgetFinish:{status:fault==='budget'?'retained':'ended'},nativeFinish:{status:fault==='native'?'retained':'closed'},pending:fault==='pending'?1:0,inhibited:false});
  expect(receipt).toMatchObject({state:'unavailable',captureComplete:false,reason:'original_not_known_OFF'});expect(lines).toEqual([]);
 }
});
it('bounds the whole raw artifact, all chunks and each actual structured logger line without cropped evidence',async()=>{
 const lines:any[]=[],a=implementation.createClaudeCurrentAudit({context,sink:(line:any)=>lines.push(line)}),original=seed(a);a.attempt(id(6),await attempt());
 const text='日'.repeat(290000);a.event('source',{text});const r=a.finish({original,outcome:'known',budgetFinish:{status:'ended'},nativeFinish:{status:'closed'},pending:0,inhibited:false});
 expect(r.captureComplete).toBe(true);expect(r.artifactBytes).toBeLessThanOrEqual(1048576);expect(lines.length).toBeLessThanOrEqual(180);expect(decode(lines).events[0].data.text).toBe(text);
 for(const auditChunk of lines)expect(Buffer.byteLength(JSON.stringify({ts:'2026-10-08T00:00:00.000Z',level:'info',msg:'serve: private Claude current acceptance audit',auditChunk}))).toBeLessThanOrEqual(8192);
});
it('bounds retained capture before accepting another large original source event',async()=>{
 const lines:any[]=[],a=implementation.createClaudeCurrentAudit({context,sink:(line:any)=>lines.push(line)}),original=seed(a);a.attempt(id(6),await attempt());
 a.event('source',{text:'x'.repeat(600000)});a.event('source',{text:'y'.repeat(600000)});
 expect(a.summary().retainedBytes).toBeLessThanOrEqual(1048576);
 expect(a.finish({original,outcome:'known',budgetFinish:{status:'ended'},nativeFinish:{status:'closed'},pending:0,inhibited:false})).toMatchObject({state:'unavailable',captureComplete:false,reason:'artifact_oversized'});expect(lines).toEqual([]);
});

it.each(['json','proposal_hash','fresh_evidence_hash','disagreement','missing','observer_throw'])('retains known settled blind %s evidence independently of semantic acceptance and requires its pairing',async mode=>{
 const lines:any[]=[],a=implementation.createClaudeCurrentAudit({context,sink:(line:any)=>lines.push(line)}),original=seed(a);
 const p={stream_id:id(7),host_revision:'1'.repeat(32),raw_name:'Guest',reason:'FIRST-REASON-ONLY',expected:{matched_channel_id:id(8),external_streamer_id:null,review_status:'approved' as const},value:{matched_channel_id:null,external_streamer_id:null,review_status:'rejected' as const}};
 const bodies:string[]=[];let reserved=0,settled=0,packet:any;
 const client=createClaudeMessages({enabled:true,apiKey:'NEVER-EXPORT-API-KEY',authority,now:()=>wall,mono:()=>0,ledger:{reserve:async request=>{reserved++;return {...request as ClaudeBudgetRequest,status:'admitted',day:'2026-10-08',startedMs:wall,reservedMicroUsd:4040960};},settle:async(_r,u)=>{settled++;return {status:'settled',actualMicroUsd:claudeUsageMicroUsd(u)!};}},fetchImpl:async(_url,options)=>{
  const body=String(options?.body);bodies.push(body);const input=bodies.length===2?JSON.parse(JSON.parse(body).messages[0].content[0].text):null;
  const answer=input?{confirm:mode!=='disagreement',proposal_hash:mode==='proposal_hash'?'9'.repeat(64):input.proposal_hash,fresh_evidence_hash:mode==='fresh_evidence_hash'?'8'.repeat(64):input.fresh_evidence_hash,reason:'Independent fresh evidence judgment.'}:null;
  return new Response(JSON.stringify({id:'msg_fixture',type:'message',role:'assistant',model:'claude-sonnet-5-5',stop_reason:input?'end_turn':'tool_use',content:input?[{type:'text',text:mode==='json'?'not JSON':JSON.stringify(answer)}]:[{type:'tool_use',id:'remove',name:'review_collaborator',input:p}],usage}),{headers:{'content-type':'application/json'}});
 }});
 // Actual runtime seam captures every physical attempt even if its pairing observer fails.
 const observed={...client,send:async(input:Parameters<typeof client.send>[0])=>{try{return await client.send(input);}finally{a.attempt(input.attemptId,client);}}};
 await observed.send({attemptId:id(6),system:[{type:'text',text:'OMIT-REPEATED-FIRST-SYSTEM'}],tools:[],messages:[{role:'user',content:[{type:'text',text:'Original private history'}]}]});
 const removal=createClaudeRemovalCheck({authority,transport:observed,now:()=>wall,mono:()=>0,monotonicDeadline:240000,system:'Independent policy',freshEvidence:async()=>packet={authority,stream_id:p.stream_id,host_revision:p.host_revision,raw_name:p.raw_name,captured_at_ms:wall,snapshot:{host_revision:p.host_revision,collaborator:p.expected},evidence:{stream_id:p.stream_id,host_revision:p.host_revision,title:'Guest asset credits'},identities:[{id:id(8),review_status:'approved'}]},...(mode==='missing'?{}:{onEvidence:(e:any)=>{if(mode==='observer_throw')throw Error('original observer failure');a.removal(e);}})});
 const result=await removal.verify({firstAttemptId:id(6),toolUseId:'remove',proposal:p});await removal.whenIdle();
 expect(result.status).toBe(['missing','observer_throw'].includes(mode)?'approved':'pending');expect(removal.consume(result,p)).toBe(['missing','observer_throw'].includes(mode));
 expect(reserved).toBe(2);expect(settled).toBe(2);expect(bodies).toHaveLength(2);expect(client.status()).toMatchObject({pending:0,inhibited:false});expect(removal.status()).toMatchObject({pending:0,inhibited:false});
 const receipt=a.finish({original,outcome:'known',budgetFinish:{status:'ended'},nativeFinish:{status:'closed'},pending:0,inhibited:false});const artifact=decode(lines);
 expect(receipt.captureComplete).toBe(!['missing','observer_throw'].includes(mode));expect(artifact.qualificationGranted).toBe(false);expect(artifact.attempts).toHaveLength(2);expect(artifact.attempts.reduce((n:number,x:any)=>n+x.actualMicroUsd,0)).toBe(800);
 const pairs=artifact.events.filter((e:any)=>e.kind==='independent_removal');expect(pairs).toHaveLength(['missing','observer_throw'].includes(mode)?0:1);
 if(pairs.length){const e=pairs[0].data;expect(e.firstAttemptId).toBe(id(6));expect(e.toolUseId).toBe('remove');expect(e.packet).toEqual(packet);expect(e.proposal).toEqual(p);expect(e.second.requestBody).toBe(bodies[1]);expect(e.second.response).toEqual(client.attemptEvidence(e.second.attemptId)!.response);expect(e.disposition).toBe(mode==='json'?'malformed':mode==='disagreement'?'disagreed':'hash_mismatch');expect(e.result.status).toBe('pending');}
 expect(JSON.stringify(artifact)).not.toContain('NEVER-EXPORT-API-KEY');
});
