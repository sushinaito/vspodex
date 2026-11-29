import {describe,it,expect} from 'vitest';
import {createHash} from 'node:crypto';
import {createClaudeMessages} from './claude-messages';

const runId='11111111-1111-4111-8111-111111111111';
const attemptId='22222222-2222-4222-8222-222222222222';
const authority=()=>({runId,kernelRunId:runId,workerId:'44444444-4444-4444-8444-444444444444',ownerId:'33333333-3333-4333-8333-333333333333',role:'batch' as const,generation:'c'.repeat(32),sourceHash:'a'.repeat(64),deadlineMs:Date.now()+240000});
const usage={input_tokens:100,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:10,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}};
const response=(content:unknown[]=[{type:'text',text:'Ready'}],stop_reason='end_turn')=>new Response(JSON.stringify({id:'msg_fixture',type:'message',role:'assistant',model:'claude-sonnet-5-5',content,stop_reason,usage}),{headers:{'content-type':'application/json'}});
const request=()=>({attemptId,system:[{type:'text' as const,text:'Fixed instructions',cache_control:{type:'ephemeral' as const}}],tools:[],messages:[{role:'user' as const,content:[{type:'text' as const,text:'Review fixture'}]}]});
function ledger(events:string[]=[]){return {reserve:async(input:unknown)=>{events.push('reserve');return {...input as ReturnType<typeof authority>,status:'admitted' as const,day:'2026-10-08',startedMs:Date.now(),reservedMicroUsd:4040960 as const} as import('./claude-review-budget').ClaudeBudgetReservation;},settle:async(_reservation:unknown,_usage:unknown)=>{events.push('settle');return {status:'settled' as const,actualMicroUsd:300};}};}

describe('Claude Messages single attempt',()=>{
 it('binds fixed historical JSON format to the original reservation and leaves normal requests unchanged',async()=>{
  for(const structured of [true,false]){
   let sent='';const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(),...(structured?{responseFormat:'replay-json' as const}:{}),fetchImpl:async(_url,init)=>{sent=String(init?.body);return response();}});
   expect((await transport.send(request())).status).toBe('response');const body=JSON.parse(sent),proof=transport.attemptEvidence(attemptId)!;
   expect(body.output_config.effort).toBe('medium');
   if(structured){expect(body.output_config.format).toMatchObject({type:'json_schema',schema:{type:'object',additionalProperties:false,required:['stream_id','status','participation_complete','candidate_decisions','participants','excluded_mentions','unresolved']}});expect(body.output_config.format.schema.properties.participants.items.$ref).toBe('#/$defs/identity');}
   else expect(body.output_config).toEqual({effort:'medium'});
   expect(proof.requestBody).toBe(sent);expect(proof.reservation.requestHash).toBe(createHash('sha256').update(sent).digest('hex'));expect(proof.reservation.requestBytes).toBe(Buffer.byteLength(sent));await transport.whenIdle();
  }
 });
 it('refuses unknown format and tools on the private historical format before admission',async()=>{
  expect(()=>createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(),responseFormat:'arbitrary',fetchImpl:async()=>response()} as never)).toThrow();
  const events:string[]=[];let calls=0;const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(events),responseFormat:'replay-json',fetchImpl:async()=>{calls++;return response();}} as never);
  const input={...request(),tools:[{name:'unexpected',description:'fixture',input_schema:{type:'object'}}]};expect((await transport.send(input)).status).toBe('incomplete');expect(events).toEqual([]);expect(calls).toBe(0);
 });
 it('keeps original provider HTTP metadata when native usage settlement is unknown',async()=>{
  let calls=0;const budget={...ledger(),settle:async()=>({status:'unknown' as const})};
  const client=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:budget,fetchImpl:async()=>{calls++;const r=response();r.headers.set('request-id','req_original_settlement');return r;}});
  expect(await client.send(request())).toEqual({status:'incomplete',reason:'usage_unknown',diagnostic:{httpStatus:200,requestId:'req_original_settlement'}});
  await client.whenIdle();expect(calls).toBe(1);expect(client.attemptBillingEvidence(attemptId)).toBeNull();expect(client.attemptEvidence(attemptId)).toBeNull();expect(client.status().inhibited).toBe(true);
 });
 it('retains immutable host-only settled billing for refusal and max_tokens without a successful attempt proof',async()=>{
  for(const stop of ['refusal','max_tokens','end_turn']){
   const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(),fetchImpl:async()=>response([{type:'text',text:'Paid fixture'}],stop)});
   const billing=(id:string)=>(transport as any).attemptBillingEvidence(id);expect(billing(attemptId)).toBeNull();const result=await transport.send(request());await transport.whenIdle();
   const paid=billing(attemptId);expect(paid).toMatchObject({status:'settled',attemptId,actualMicroUsd:300,usage,reservation:{attemptId,status:'admitted',reservedMicroUsd:4040960}});expect(paid.reservation.requestHash).toBe(createHash('sha256').update(paid.requestBody).digest('hex'));expect(Object.isFrozen(paid)).toBe(true);expect(Object.isFrozen(paid.usage)).toBe(true);expect(JSON.stringify(paid)).not.toContain('inert-fixture-key');expect(billing('unknown')).toBeNull();
   expect(result.status).toBe(stop==='end_turn'?'response':'incomplete');expect(transport.attemptEvidence(attemptId)===null).toBe(stop!=='end_turn');
  }
 });
 it('never publishes billing from an unknown or unequal original settlement ACK',async()=>{
  for(const status of ['unknown','wrong_cost']){const budget=ledger();budget.settle=async()=>status==='unknown'?{status:'unknown'} as any:{status:'settled',actualMicroUsd:301};const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:budget,fetchImpl:async()=>response()});expect((await transport.send(request())).status).toBe('incomplete');expect((transport as any).attemptBillingEvidence(attemptId)).toBeNull();expect(transport.attemptEvidence(attemptId)).toBeNull();expect(transport.status().inhibited).toBe(true);}
 });
 it('publishes host-only attempt evidence only after real admission, verified response and usage settlement',async()=>{
  const events:string[]=[],budget=ledger(events);let sent='';
  const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:budget,fetchImpl:async(_url,options)=>{sent=String(options?.body);return response();}});
  const evidence=(id:string)=>(transport as any).attemptEvidence(id);
  expect(evidence(attemptId)).toBeNull();
  const result=await transport.send(request()),proof=evidence(attemptId);
  expect(proof).toMatchObject({attemptId,requestBody:sent,actualMicroUsd:300,reservation:{status:'admitted',attemptId,requestHash:createHash('sha256').update(sent).digest('hex')},response:result});
  expect(Object.isFrozen(proof)).toBe(true);expect(Object.isFrozen(proof.reservation)).toBe(true);expect(Object.isFrozen(proof.response.content)).toBe(true);
  expect(JSON.stringify(proof)).not.toContain('inert-fixture-key');expect(evidence('unknown')).toBeNull();
 });
 it('never issues an independent-check proof from unknown settlement, refusal or incomplete response',async()=>{
  for(const control of ['unknown','refusal']){
   const budget=ledger();if(control==='unknown')budget.settle=async()=>({status:'unknown'}as any);
   const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:budget,fetchImpl:async()=>response([{type:'text',text:'Fixture'}],control==='refusal'?'refusal':'end_turn')});
   expect((await transport.send(request())).status).toBe('incomplete');expect((transport as any).attemptEvidence(attemptId)).toBeNull();
  }
 });
 it('tracks actual dispatch and known usage settlement separately from supported removal evidence',async()=>{
  for(const control of ['refusal','max_tokens','denied']){
   const budget=ledger(),events:string[]=[];if(control==='denied')budget.reserve=async()=>({status:'denied'} as any);
   const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:budget,fetchImpl:async()=>{events.push('http');return response([{type:'text',text:'Incomplete'}],control);}});
   expect((transport as any).attemptExecution(attemptId)).toBeNull();await transport.send(request());
   expect((transport as any).attemptExecution(attemptId)).toEqual({dispatched:control!=='denied',usageSettled:control!=='denied'});expect(transport.attemptEvidence(attemptId)).toBeNull();expect(events).toEqual(control==='denied'?[]:['http']);
  }
 });
 it('reserves exact immutable request before one HTTP and settles verified usage',async()=>{
  const events:string[]=[],budget=ledger(events);let sent='';
  const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:budget,fetchImpl:async(url,options)=>{
   events.push('http');expect(url).toBe('https://api.anthropic.com/v1/messages');sent=String(options?.body);
   expect(options?.redirect).toBe('error');expect(new Headers(options?.headers).get('x-api-key')).toBe('inert-fixture-key');return response();
  }});
  const result=await transport.send(request());
  expect(result.status).toBe('response');expect(events).toEqual(['reserve','http','settle']);
  expect(JSON.parse(sent)).toMatchObject({model:'claude-sonnet-5-5',output_config:{effort:'medium'},max_tokens:4096});
  expect(createHash('sha256').update(sent).digest('hex')).toHaveLength(64);
 });
 it('OFF, missing key and oversized captured payload refuse before any debit or HTTP',async()=>{
  for(const control of ['off','key','body']){
   let calls=0;const events:string[]=[],input=request();if(control==='body')input.messages[0]!.content[0]!.text='x'.repeat(1048576);
   const transport=createClaudeMessages({enabled:control!=='off',apiKey:control==='key'?undefined:'inert-fixture-key',authority:authority(),ledger:ledger(events),fetchImpl:async()=>{calls++;return response();}});
   expect((await transport.send(input)).status).toBe('incomplete');expect(calls).toBe(0);expect(events).toEqual([]);
  }
 });
 it('memoizes same-ID reentrancy, refuses overlaps and stops after eight attempts',async()=>{
  let calls=0;let same:Promise<unknown>|undefined,other:Promise<unknown>|undefined;const events:string[]=[];
  let transport:ReturnType<typeof createClaudeMessages>;
  transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(events),fetchImpl:async()=>{
   calls++;if(calls===1){same=transport.send(request());other=transport.send({...request(),attemptId:'55555555-5555-4555-8555-555555555555'});}return response();
  }});
  const first=transport.send(request());await first;expect(same).toBe(first);expect(await other).toMatchObject({status:'incomplete'});
  for(let i=3;i<=9;i++)expect((await transport.send({...request(),attemptId:`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`})).status).toBe('response');
  expect(await transport.send({...request(),attemptId:'00000000-0000-4000-8000-000000000010'})).toMatchObject({status:'incomplete'});expect(calls).toBe(8);
 });
 it('rejects ambiguous, refused and truncated envelopes without publishing tool content',async()=>{
  const valid={id:'msg_fixture',type:'message',role:'assistant',model:'claude-sonnet-5-5',content:[{type:'tool_use',id:'tool_fixture',name:'review_read',input:{}}],stop_reason:'tool_use',usage};
  for(const value of [{...valid,error:{type:'api_error'}},{...valid,stop_reason:'max_tokens'},{...valid,stop_reason:'refusal'},{...valid,content:[...valid.content,...valid.content]},{...valid,model:'other'},{...valid,usage:{...usage,input_tokens:-1}}]){
   const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(),fetchImpl:async()=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}})});
   expect(await transport.send(request())).toMatchObject({status:'incomplete'});
  }
 });
 it('enforces decoded response bytes before parsing or usage settlement',async()=>{
  const events:string[]=[];
  const valid=await response().text();
  const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(events),fetchImpl:async()=>new Response(valid+' '.repeat(262144),{headers:{'content-type':'application/json'}})});
  expect(await transport.send(request())).toMatchObject({status:'incomplete'});expect(events).toEqual(['reserve']);
 });
 it('rejects duplicate JSON keys that could hide refusal or an unsafe tool argument',async()=>{
  const base=await response().text();
  for(const body of [base.replace('"stop_reason":"end_turn"','"stop_reason":"refusal","stop_reason":"end_turn"'),base.replace('"input_tokens":100','"input_tokens":-1,"input_tokens":100')]){
   const events:string[]=[];const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(events),fetchImpl:async()=>new Response(body,{headers:{'content-type':'application/json'}})});
   expect(await transport.send(request())).toMatchObject({status:'incomplete'});expect(events).toEqual(['reserve']);
  }
 });
 it('returns bounded unknown while retaining late fetch and original body cancellation',async()=>{
  let fetched!:(value:Response)=>void,canceled!:()=>void,cancelCalled=false;
  const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(),requestMs:10,drainMs:10,fetchImpl:()=>new Promise(resolve=>{fetched=resolve;})});
  const result=await Promise.race([transport.send(request()),new Promise<{status:string}>(resolve=>setTimeout(()=>resolve({status:'pending'}),60))]);
  if(result.status==='pending'){fetched(response());await transport.whenIdle();}
  expect(result).toMatchObject({status:'incomplete',reason:'drain_unknown'});
  let idle=false;void transport.whenIdle().then(()=>{idle=true;});
  fetched(new Response(new ReadableStream<Uint8Array>({cancel(){cancelCalled=true;return new Promise<void>(resolve=>{canceled=resolve;});}}),{headers:{'content-type':'application/json'}}));
  await new Promise(resolve=>setTimeout(resolve,5));expect(cancelCalled).toBe(true);expect(idle).toBe(false);expect(transport.status().inhibited).toBe(true);
  canceled();await transport.whenIdle();expect(idle).toBe(true);
 });
 it('binds exact inline JPEG accounting and refuses provider server tools before debit',async()=>{
  const image=Buffer.from([255,216,255,217]);let reservation:Record<string,unknown>|undefined;const budget=ledger();
  const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:{...budget,reserve:async(input)=>{reservation=input as Record<string,unknown>;return budget.reserve(input);}},fetchImpl:async()=>response()});
  const input={...request(),messages:[{role:'user' as const,content:[{type:'image',source:{type:'base64',media_type:'image/jpeg',data:image.toString('base64')}}]}]};
  expect((await transport.send(input)).status).toBe('response');expect(reservation).toMatchObject({imageCount:1,imageBytes:4,imageHash:createHash('sha256').update(JSON.stringify([[createHash('sha256').update(image).digest('hex'),4]])).digest('hex')});
  const events:string[]=[];const unsafe=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(events),fetchImpl:async()=>response()});
  expect(await unsafe.send({...request(),tools:[{type:'web_search_20260209',name:'web_search'} as never]})).toMatchObject({status:'incomplete'});expect(events).toEqual([]);
 });
 it('inhibits the scope when admitted delivery leaves its conservative debit unsettled',async()=>{
  const events:string[]=[];let calls=0;
  const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(events),fetchImpl:async()=>{calls++;return new Response('{}',{status:400,headers:{'content-type':'application/json'}});}});
  expect((await transport.send(request())).status).toBe('incomplete');expect(transport.status().inhibited).toBe(true);
  await transport.send({...request(),attemptId:'00000000-0000-4000-8000-000000000013'});expect(calls).toBe(1);expect(events).toEqual(['reserve']);
 });
 it('captures the private HTTP dependency before reentrant admission callbacks',async()=>{
  let original=0,hijacked=0;const budget=ledger();
  const options={enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:budget,fetchImpl:async()=>{original++;return response();}};
  options.ledger={...budget,reserve:async input=>{options.fetchImpl=async()=>{hijacked++;return response();};return budget.reserve(input);}};
  const transport=createClaudeMessages(options);expect((await transport.send(request())).status).toBe('response');expect(original).toBe(1);expect(hijacked).toBe(0);
 });
 it('honors the original monotonic anchor after admission despite wall-clock rollback',async()=>{
  let wall=1000,mono=0,calls=0;const budget=ledger(),events:string[]=[];
  const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:{...authority(),deadlineMs:241000},monotonicDeadline:50,now:()=>wall,mono:()=>mono,ledger:{...budget,reserve:async input=>{events.push('reserve');wall=500;mono=51;return budget.reserve(input);}},fetchImpl:async()=>{calls++;return response();}});
  expect(await transport.send(request())).toMatchObject({status:'incomplete'});expect(calls).toBe(0);expect(events).toEqual(['reserve']);
 });
});


it('retains only bounded HTTP diagnostic fields without response text, settlement or retry',async()=>{
 for(const requestId of ['req_provider_rejection','not a valid request ID','req_'+ 'x'.repeat(129)]){
  const events:string[]=[];let calls=0;
  const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(events),fetchImpl:async()=>{
   calls++;return new Response('private provider error text',{status:400,headers:{'content-type':'application/json','request-id':requestId}});
  }});
  const result=await transport.send(request());await transport.whenIdle();
  expect(result).toEqual({status:'incomplete',reason:'http_or_mime',diagnostic:{httpStatus:400,requestId:requestId==='req_provider_rejection'?requestId:null}});
  expect(JSON.stringify(result)).not.toMatch(/private provider error text|inert-fixture-key/);
  expect(transport.status()).toMatchObject({pending:0,inhibited:true});expect(events).toEqual(['reserve']);
  expect(transport.attemptEvidence(attemptId)).toBeNull();expect(transport.attemptBillingEvidence(attemptId)).toBeNull();
  await transport.send({...request(),attemptId:'00000000-0000-4000-8000-000000000099'});expect(calls).toBe(1);
 }
});

it.each(['errored rejection body','malformed success JSON'])('retains observed headers after %s without releasing the original hold',async(kind)=>{
 const events:string[]=[];let calls=0;const status=kind==='errored rejection body'?400:200;
 const transport=createClaudeMessages({enabled:true,apiKey:'inert-fixture-key',authority:authority(),ledger:ledger(events),fetchImpl:async()=>{
  calls++;
  const body=kind==='errored rejection body'?new ReadableStream<Uint8Array>({start(controller){controller.error(Error('private stream failure'));}}):'private invalid JSON';
  return new Response(body,{status,headers:{'content-type':'application/json','request-id':'req_original_headers'}});
 }});
 const result=await transport.send(request());await transport.whenIdle();
 expect(result).toEqual({status:'incomplete',reason:'transport_unknown',diagnostic:{httpStatus:status,requestId:'req_original_headers'}});
 expect(JSON.stringify(result)).not.toMatch(/private|inert-fixture-key/);
 expect(transport.status()).toEqual({pending:0,inhibited:true});expect(events).toEqual(['reserve']);
 expect(transport.attemptEvidence(attemptId)).toBeNull();expect(transport.attemptBillingEvidence(attemptId)).toBeNull();
 await transport.send({...request(),attemptId:'00000000-0000-4000-8000-000000000098'});expect(calls).toBe(1);
});
