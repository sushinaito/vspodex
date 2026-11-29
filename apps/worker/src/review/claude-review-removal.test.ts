import {it,expect} from 'vitest';
import {createHash} from 'node:crypto';
import {createClaudeMessages, type ClaudeAuthority} from './claude-messages';
const implementation:Record<string,any>=await import(/* @vite-ignore */ './'+'claude-review-removal').catch(()=>({}));
const create=(options:unknown)=>implementation.createClaudeRemovalCheck(options);
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
const usage={input_tokens:100,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:20,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}};
const authority=():ClaudeAuthority=>({runId:id(1),kernelRunId:id(2),workerId:id(3),ownerId:id(4),role:'batch',generation:'a'.repeat(32),sourceHash:'b'.repeat(64),deadlineMs:Date.now()+240000});
const proposal=()=>({stream_id:id(5),host_revision:'c'.repeat(32),raw_name:'Partner',reason:'FIRST_VERDICT_SECRET',expected:{matched_channel_id:id(6),external_streamer_id:null,review_status:'approved' as const},value:{matched_channel_id:null,external_streamer_id:null,review_status:'rejected' as const}});
async function fixture(p=proposal(),mode='valid'){
 const a=authority(),bodies:string[]=[];let packet:Record<string,unknown>,settles=0;
 const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:a,ledger:{reserve:async(input)=>({...input as any,status:'admitted',day:'2026-10-08',startedMs:Date.now(),reservedMicroUsd:4040960}),settle:async()=>++settles===2&&mode==='unknown'?{status:'unknown' as const}:{status:'settled' as const,actualMicroUsd:400}},fetchImpl:async(_url,options)=>{
  const body=String(options?.body);bodies.push(body);
  const secondInput=bodies.length>1?JSON.parse(JSON.parse(body).messages[0].content[0].text):null;
  let text=secondInput?JSON.stringify({confirm:mode==='false'?false:mode==='boolean'?'true':true,proposal_hash:mode==='hash'?'d'.repeat(64):secondInput.proposal_hash,fresh_evidence_hash:secondInput.fresh_evidence_hash,reason:'Fresh independent evidence supports exclusion.'}):'';
  if(mode==='duplicate')text=text.replace('"confirm":true','"confirm":false,"confirm":true');
  const content=bodies.length===1?[{type:'tool_use',id:'remove_1',name:'review_collaborator',input:p}]:[{type:'text',text}];
  return new Response(JSON.stringify({id:'msg_fixture',type:'message',role:'assistant',model:'claude-sonnet-5-5',content,stop_reason:bodies.length===1?'tool_use':mode==='refusal'?'refusal':mode==='truncated'?'max_tokens':'end_turn',usage}),{headers:{'content-type':'application/json'}});
 }});
 await transport.send({attemptId:id(8),system:[{type:'text',text:'First pass'}],tools:[],messages:[{role:'user',content:[{type:'text',text:'First private history'}]}]});
 const freshEvidence=async():Promise<Record<string,unknown>>=>packet={authority:a,stream_id:p.stream_id,host_revision:p.host_revision,raw_name:p.raw_name,captured_at_ms:Date.now(),snapshot:{host_revision:p.host_revision,collaborator:p.expected},evidence:{stream_id:p.stream_id,host_revision:p.host_revision,title:'Host solo broadcast',description:'Partner is credited artwork only',chat:[],complete:false},identities:[{id:p.expected.external_streamer_id??p.expected.matched_channel_id,display_name:'Partner',review_status:'approved'}]};
 return {a,p,transport,bodies,freshEvidence};
}
it('checks reversible external rejection independently while refusing external identity unlinking',async()=>{
 const p=proposal();p.expected.matched_channel_id=null as any;p.expected.external_streamer_id=id(7) as any;
 p.value.external_streamer_id=id(7) as any;const f=await fixture(p),check=create({authority:f.a,transport:f.transport,freshEvidence:f.freshEvidence,now:Date.now,mono:()=>0,monotonicDeadline:240000,system:'Independent reviewer'});
 const result=await check.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:p});expect(result.status).toBe('approved');expect(f.bodies).toHaveLength(2);expect(check.consume(result,p)).toBe(true);
 const unlink={...p,value:{...p.value,external_streamer_id:null}},g=await fixture(unlink as any);let sources=0;
 const unsupported=create({authority:g.a,transport:g.transport,freshEvidence:async()=>{sources++;return g.freshEvidence();},now:Date.now,mono:()=>0,monotonicDeadline:240000,system:'Independent reviewer'});
 expect(await unsupported.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:unlink})).toMatchObject({status:'pending',reason:'external_unlink_unsupported'});expect(sources).toBe(0);expect(g.bodies).toHaveLength(1);
});
it('checks pending roster rejection independently while leaving additions and approval without a second call',async()=>{
 const p=proposal();p.expected.review_status='pending' as any;const f=await fixture(p);
 const check=create({authority:f.a,transport:f.transport,freshEvidence:f.freshEvidence,now:Date.now,mono:()=>0,monotonicDeadline:240000,system:'Independent reviewer'});
 expect(await check.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:p})).toMatchObject({status:'approved'});expect(f.bodies).toHaveLength(2);
 const approved=proposal();approved.value={...approved.expected} as any;const g=await fixture(approved);let sources=0;
 const noCheck=create({authority:g.a,transport:g.transport,freshEvidence:async()=>{sources++;return g.freshEvidence();},now:Date.now,mono:()=>0,monotonicDeadline:240000,system:'Independent reviewer'});
 expect(await noCheck.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:approved})).toMatchObject({status:'pending',reason:'not_roster_removal'});expect(sources).toBe(0);expect(g.bodies).toHaveLength(1);
});
it('uses two genuinely settled local transport attempts and a blind tool-less second request',async()=>{
 const f=await fixture(),system='Independently judge THIS-stream participation. Missing visual evidence or absence alone means confirm=false.';
 const check=create({authority:f.a,transport:f.transport,freshEvidence:f.freshEvidence,now:Date.now,mono:()=>0,monotonicDeadline:240000,system});
 const result=await check.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:f.p});
 expect(result).toMatchObject({status:'approved',proposalHash:sha(JSON.stringify(f.p))});expect(result.secondAttemptId).not.toBe(id(8));
 expect(f.bodies).toHaveLength(2);const second=JSON.parse(f.bodies[1]!);
 expect(second.tools).toEqual([]);expect(second.system).toEqual([{type:'text',text:system+implementation.CLAUDE_REMOVAL_RESPONSE_INSTRUCTIONS}]);expect(second.messages).toHaveLength(1);expect(second.messages[0].role).toBe('user');
 expect(f.bodies[1]).not.toContain('FIRST_VERDICT_SECRET');expect(f.bodies[1]).not.toContain('First private history');
 expect(f.transport.attemptEvidence(result.secondAttemptId)).not.toBeNull();
});
it('memoizes one owned proposal before reentrant fresh callbacks and mints an exact one-use private permit',async()=>{
 const f=await fixture(),input={firstAttemptId:id(8),toolUseId:'remove_1',proposal:f.p};let nested:Promise<unknown>|undefined,sources=0;let check:any;
 check=create({authority:f.a,transport:f.transport,freshEvidence:async()=>{if(++sources===1)nested=check.verify(input);return f.freshEvidence();},now:Date.now,mono:()=>0,monotonicDeadline:240000,system:'Independent reviewer'});
 const first=check.verify(input),duplicate=check.verify(input);expect(duplicate).toBe(first);await Promise.resolve();expect(nested).toBe(first);
 const result=await first;expect(result.status).toBe('approved');expect(sources).toBe(1);expect(f.bodies).toHaveLength(2);expect(Object.isFrozen(result)).toBe(true);
 expect(check.consume({...result},f.p)).toBe(false);expect(check.consume(result,{...f.p,host_revision:'d'.repeat(32)})).toBe(false);
 expect(check.consume(result,f.p)).toBe(true);expect(check.consume(result,f.p)).toBe(false);
 expect(await check.verify({...input,proposal:{...f.p,value:{...f.p.value,matched_channel_id:id(9)}}})).toMatchObject({status:'pending',reason:'proposal_binding_mismatch'});
});
it('refuses premature or mismatched first authority/body/hash/tool evidence before fresh acquisition',async()=>{
 for(const change of ['premature','authority','body','hash','tool']){
  const f=await fixture();let sources=0;const original=f.transport.attemptEvidence(id(8))!;
  const transport={...f.transport,attemptEvidence:()=>{if(change==='premature')return null;const proof=JSON.parse(JSON.stringify(original));if(change==='authority')proof.reservation.kernelRunId=id(10);if(change==='body')proof.requestBody=proof.requestBody.replace('First pass','Wrong pass');if(change==='hash')proof.reservation.requestHash='e'.repeat(64);if(change==='tool')proof.response.content[0].id='other_tool';return proof;}};
  const check=create({authority:f.a,transport,freshEvidence:async()=>{sources++;return f.freshEvidence();},now:Date.now,mono:()=>0,monotonicDeadline:240000,system:'Independent reviewer'});
  expect((await check.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:f.p})).status).toBe('pending');expect(sources).toBe(0);expect(f.bodies).toHaveLength(1);
 }
});
it('refuses changed expected state/revision, old source time and oversized fresh packets before a second call',async()=>{
 for(const change of ['expected','revision','old','oversize']){
  const f=await fixture();const freshEvidence=async()=>{const packet=await f.freshEvidence();if(change==='expected')packet.snapshot={host_revision:f.p.host_revision,collaborator:null};if(change==='revision')packet.host_revision='d'.repeat(32);if(change==='old')packet.captured_at_ms=0;if(change==='oversize')packet.extra='x'.repeat(16384);return packet;};
  const check=create({authority:f.a,transport:f.transport,freshEvidence,now:Date.now,mono:()=>0,monotonicDeadline:240000,system:'Independent reviewer'});
  expect(await check.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:f.p})).toMatchObject({status:'pending',reason:'fresh_evidence_mismatch'});expect(f.bodies).toHaveLength(1);
 }
});
it('bounds the original fresh-source await while retaining its unsettled promise and suppressing late dispatch',async()=>{
 const f=await fixture();let release!:(packet:unknown)=>void;const held=new Promise(resolve=>{release=resolve;});
 const check=create({authority:f.a,transport:f.transport,freshEvidence:()=>held,now:Date.now,mono:()=>0,monotonicDeadline:15,system:'Independent reviewer'});
 const first=check.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:f.p});
 const result=await Promise.race([first,new Promise(resolve=>setTimeout(()=>resolve({status:'not_bounded'}),50))]);
 let idle=false;void check.whenIdle().then(()=>{idle=true;});await new Promise(resolve=>setTimeout(resolve,2));const beforeRelease=idle;
 release(await f.freshEvidence());await check.whenIdle();await first;
 expect(result).toMatchObject({status:'unknown',reason:'original_deadline_unknown'});expect(beforeRelease).toBe(false);expect(f.bodies).toHaveLength(1);expect(check.status().inhibited).toBe(true);
});
it('requires the fresh exact approved roster identity rather than a timestamped empty lookup',async()=>{
 const f=await fixture(),check=create({authority:f.a,transport:f.transport,freshEvidence:async()=>({...await f.freshEvidence(),identities:[]}),now:Date.now,mono:()=>0,monotonicDeadline:240000,system:'Independent reviewer'});
 expect(await check.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:f.p})).toMatchObject({status:'pending',reason:'fresh_identity_missing'});expect(f.bodies).toHaveLength(1);
});
it('denies malformed/refused/truncated or unknown second answers without a consumable permit',async()=>{
 for(const mode of ['duplicate','boolean','hash','false','refusal','truncated','unknown']){
  const f=await fixture(proposal(),mode),check=create({authority:f.a,transport:f.transport,freshEvidence:f.freshEvidence,now:Date.now,mono:()=>0,monotonicDeadline:240000,system:'Independent reviewer'});
  const result=await check.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:f.p});expect(result.status).toBe(mode==='unknown'?'unknown':'pending');expect(check.consume(result,f.p)).toBe(false);expect(f.bodies).toHaveLength(2);
  if(mode==='unknown')expect(check.status().inhibited).toBe(true);
 }
});
it('preserves the original monotonic expiry under wall rollback and shares the remaining eight-call limit',async()=>{
 const f=await fixture();let wall=Date.now(),elapsed=0;
 const check=create({authority:f.a,transport:f.transport,freshEvidence:async()=>{const packet=await f.freshEvidence();wall-=60000;elapsed=240001;return packet;},now:()=>wall,mono:()=>elapsed,monotonicDeadline:240000,system:'Independent reviewer'});
 expect((await check.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:f.p})).status).toBe('unknown');expect(f.bodies).toHaveLength(1);
 const g=await fixture();for(let n=10;n<17;n++)await g.transport.send({attemptId:id(n),system:[{type:'text',text:'Fixed'}],tools:[],messages:[{role:'user',content:[{type:'text',text:JSON.stringify({proposal_hash:'unused',fresh_evidence_hash:'unused'})}]}]});
 const exhausted=create({authority:g.a,transport:g.transport,freshEvidence:g.freshEvidence,now:Date.now,mono:()=>0,monotonicDeadline:240000,system:'Independent reviewer'});
 const result=await exhausted.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:g.p});expect(result.status).toBe('pending');expect(exhausted.consume(result,g.p)).toBe(false);expect(g.bodies).toHaveLength(8);
});
it('captures the original trusted callbacks instead of accepting a later option replacement',async()=>{
 const f=await fixture(),options={authority:f.a,transport:f.transport,freshEvidence:f.freshEvidence,now:Date.now,mono:()=>0,monotonicDeadline:240000,system:'Independent reviewer'},check=create(options);
 options.freshEvidence=async()=>{throw Object.assign(Error('redacted fixture'),{outcome:'unknown'});};
 options.transport={...f.transport,send:async()=>({status:'incomplete',reason:'replacement'})} as any;
 const result=await check.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:f.p});expect(result.status).toBe('approved');expect(f.bodies).toHaveLength(2);expect(check.consume(result,f.p)).toBe(true);
});
it('asks a substantive independent judgment and exact bounded canonical confirmation in the actual second request',async()=>{
 const f=await fixture(),check=create({authority:f.a,transport:f.transport,freshEvidence:f.freshEvidence,now:Date.now,mono:()=>0,monotonicDeadline:240000,system:'Fixed independent policy'});
 await check.verify({firstAttemptId:id(8),toolUseId:'remove_1',proposal:f.p});
 const text=JSON.parse(f.bodies[1]!).system[0].text;
 for(const required of ['THIS-stream','uncertain','absence alone','minified JSON','confirm','proposal_hash','fresh_evidence_hash'])expect(text).toContain(required);
});
