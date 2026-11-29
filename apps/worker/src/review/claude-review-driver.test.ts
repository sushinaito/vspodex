import {describe,it,expect} from 'vitest';
import {createClaudeReviewDriver} from './claude-review-driver';
import type {ClaudeResponse,ClaudeSend} from './claude-messages';
const usage={input_tokens:100,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:10,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}};
const tool=(id:string,name='review_read',input:Record<string,unknown>={})=>({type:'tool_use',id,name,input});
const answer=(content:Record<string,unknown>[],stopReason:'tool_use'|'end_turn'):ClaudeResponse=>({status:'response',content,stopReason,usage});
const config=()=>({enabled:true,work:true,role:'batch' as const,runId:'11111111-1111-4111-8111-111111111111',deadlineMs:Date.now()+240000,system:[{type:'text',text:'Fixed source'}],tools:[{name:'review_read',description:'Read scoped fixture',input_schema:{type:'object'}}],initialContent:[{type:'text',text:'Review owned fixture'}],validateTool:()=>true,callTool:async()=>({content:[{type:'text' as const,text:'D1 fixture receipt'}],structuredContent:{protocol:'fixture',result:{}},originalResponse:'fixture-wire'})});
const transport=(replies:ClaudeResponse[],sent:ClaudeSend[]=[])=>({send:async(input:ClaudeSend)=>{sent.push(input);return replies.shift()!;},status:()=>({pending:0,inhibited:false}),whenIdle:async()=>{}});
describe('Owned Claude review driver',()=>{
 it('exposes the exact physical attempt to a trusted observer only after validating the whole model tool batch',async()=>{
  const sent:ClaudeSend[]=[],observed:any[]=[],base=config(),reply=answer([tool('owned')],'tool_use');
  const driver=createClaudeReviewDriver({...base,transport:transport([reply,answer([],'end_turn')],sent),onResponse:(value:unknown)=>{observed.push(value);}}as any);
  expect((await driver.run()).status).toBe('end_turn');expect(observed).toHaveLength(2);expect(observed[0]).toEqual({attemptId:sent[0]!.attemptId,response:reply});
  const rejected:any[]=[],invalid=createClaudeReviewDriver({...base,transport:transport([answer([tool('a'),tool('b','unknown')],'tool_use')]),onResponse:(value:unknown)=>{rejected.push(value);}}as any);
  expect((await invalid.run()).status).toBe('incomplete');expect(rejected).toEqual([]);
 });
 it('runs exact tools sequentially and preserves original thinking and tool-result order',async()=>{
  const sent:ClaudeSend[]=[],calls:string[]=[],thinking={type:'thinking',thinking:'',signature:'opaque-fixture'};
  const first=answer([thinking,tool('tool_a'),tool('tool_b')],'tool_use');
  let active=0;
  const driver=createClaudeReviewDriver({...config(),transport:transport([first,answer([{type:'text',text:'Done'}],'end_turn')],sent),callTool:async(input)=>{
   expect(active++).toBe(0);calls.push(input.rpcId as string);await Promise.resolve();active--;return {content:[{type:'text' as const,text:'fixture'}],structuredContent:{protocol:'fixture',result:{}},originalResponse:'wire'};
  }});
  expect(await driver.run()).toMatchObject({status:'end_turn',complete:false,attempts:2,toolCalls:2});expect(calls).toEqual(['tool_a','tool_b']);
  expect(sent[1]!.messages[1]!.content).toEqual(first.status==='response'?first.content:[]);
  expect(sent[1]!.messages[2]!.content.map(x=>x.tool_use_id)).toEqual(['tool_a','tool_b']);
 });
 it('validates the whole tool batch and defaults to denying successful finish before any tool',async()=>{
  for(const control of ['unknown','invalid','duplicate','finish']){
   let calls=0;const last=control==='unknown'?tool('b','unknown'):control==='invalid'?tool('b','review_read',{invalid:true}):control==='duplicate'?tool('a'):tool('b','review_finish',{succeeded:true});
   const base=config(),driver=createClaudeReviewDriver({...base,tools:[...base.tools,{name:'review_finish',description:'Owned finish',input_schema:{type:'object'}}],transport:transport([answer([tool('a'),last],'tool_use'),answer([],'end_turn')]),validateTool:input=>!(input.arguments as Record<string,unknown>).invalid,callTool:async()=>{calls++;return base.callTool();}});
   expect(await driver.run()).toMatchObject({status:'incomplete',complete:false});expect(calls).toBe(0);
  }
 });
 it('caps the owned loop at eight turns and coalesces repeated runs; empty work sends zero',async()=>{
  const sent:ClaudeSend[]=[],driver=createClaudeReviewDriver({...config(),transport:transport(Array.from({length:10},(_,i)=>answer([tool('tool_'+i)],'tool_use')),sent)});
  const first=driver.run();expect(driver.run()).toBe(first);expect(await first).toMatchObject({status:'incomplete',complete:false,attempts:8});expect(sent).toHaveLength(8);
  const emptySent:ClaudeSend[]=[],empty=createClaudeReviewDriver({...config(),work:false,transport:transport([],emptySent)});
  expect(await empty.run()).toMatchObject({status:'no_work',complete:false,attempts:0});expect(emptySent).toHaveLength(0);
 });
 it('retains sticky unknown tool ownership instead of advertising a terminal run',async()=>{
  const sent:ClaudeSend[]=[],driver=createClaudeReviewDriver({...config(),transport:transport([answer([tool('tool_a')],'tool_use')],sent),toolStatus:()=>({pending:1}),callTool:async()=>{throw Object.assign(new Error('inert fixture'),{outcome:'unknown'});}});
  expect(await driver.run()).toMatchObject({status:'incomplete',complete:false,knownTerminal:false,physicalPending:true});expect(sent).toHaveLength(1);expect(driver.status().inhibited).toBe(true);
 });
 it('preserves exact structured D1 result and original image bytes in the model tool result',async()=>{
  const sent:ClaudeSend[]=[],structuredContent={protocol:'tsukimi-cursor-review/d1-native-v1',result:{stream_ids:['fixture-stream'],covered_ids:[]}},data=Buffer.from([255,216,255,217]).toString('base64');
  const driver=createClaudeReviewDriver({...config(),transport:transport([answer([tool('tool_a')],'tool_use'),answer([],'end_turn')],sent),callTool:async()=>({content:[{type:'text',text:'Operation acknowledged'},{type:'image',mimeType:'image/jpeg',data}],structuredContent,originalResponse:'fixture-original-wire'})});
  expect((await driver.run()).status).toBe('end_turn');
  const result=sent[1]!.messages[2]!.content[0]!,content=result.content as Record<string,unknown>[];
  expect(content.filter(x=>x.type==='text'&&x.text===JSON.stringify(structuredContent))).toHaveLength(1);
  expect(content.find(x=>x.type==='image')).toEqual({type:'image',source:{type:'base64',media_type:'image/jpeg',data}});
 });
 it('bounds the public run while retaining an unresolved original tool and suppressing later turns',async()=>{
  let release!:(value:Awaited<ReturnType<ReturnType<typeof config>['callTool']>>)=>void;
  const sent:ClaudeSend[]=[],base=config(),driver=createClaudeReviewDriver({...base,deadlineMs:Date.now()+25,transport:transport([answer([tool('tool_a')],'tool_use'),answer([],'end_turn')],sent),callTool:()=>new Promise(resolve=>{release=resolve;})});
  const result=await Promise.race([driver.run(),new Promise<{status:string}>(resolve=>setTimeout(()=>resolve({status:'pending'}),60))]);
  if(result.status==='pending'){release(await base.callTool());await driver.run();}
  expect(result).toMatchObject({status:'incomplete',knownTerminal:false,physicalPending:true});
  let idle=false;void driver.whenIdle().then(()=>{idle=true;});await Promise.resolve();expect(idle).toBe(false);
  release(await base.callTool());await driver.whenIdle();expect(sent).toHaveLength(1);expect(driver.status().inhibited).toBe(true);
 });
 it('captures default-OFF policy before the caller mutates its configuration',async()=>{
  const sent:ClaudeSend[]=[],options={...config(),enabled:false,transport:transport([answer([],'end_turn')],sent)},driver=createClaudeReviewDriver(options);
  options.enabled=true;expect(await driver.run()).toMatchObject({status:'no_work',attempts:0});expect(sent).toHaveLength(0);
 });
 it('whenIdle observes the original driver send promise, not just dependency status',async()=>{
  let release!:(value:ClaudeResponse)=>void,idle=false;
  const driver=createClaudeReviewDriver({...config(),transport:{send:()=>new Promise(resolve=>{release=resolve;}),status:()=>({pending:0,inhibited:false}),whenIdle:async()=>{}}});
  const run=driver.run();await Promise.resolve();void driver.whenIdle().then(()=>{idle=true;});await Promise.resolve();await Promise.resolve();
  if(idle){release(answer([],'end_turn'));await run;}
  expect(idle).toBe(false);release(answer([],'end_turn'));await run;await driver.whenIdle();expect(idle).toBe(true);
 });
});
