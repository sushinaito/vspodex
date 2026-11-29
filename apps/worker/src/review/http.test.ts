import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCorrectionHandler } from './http';
import { CorrectionBudgetError } from './budget';
import { schemas, toolDefinitions } from './contracts';
const dispatchImplementation:Record<string,any>=await import(/* @vite-ignore */ './'+'correction-dispatch').catch(()=>({}));

const token = 't'.repeat(48);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async() => { for (const close of cleanups.splice(0)) await close(); });
async function fixture(configured = true,dispatch?:any) {
  let time = 0;
  const call = vi.fn(async() => ({status:'applied',changed:1}));
  const handler = createCorrectionHandler({token:configured ? token : undefined,
    databaseUrl:'postgres://grok_bot_corrections@localhost/test',
    ...(dispatch?{dispatch}:{store:{call,close:async() => {}}}),now:() => time});
  const server = http.createServer(handler.handle);
  await new Promise<void>((resolve,reject) => {server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const port = (server.address() as {port:number}).port;
  cleanups.push(() => new Promise(resolve => server.close(() => resolve())));
  const request = (body:unknown, headers:Record<string,string>={}) => fetch(`http://127.0.0.1:${port}`,{
    method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json',
      accept:'application/json, text/event-stream',...headers},body:JSON.stringify(body)});
  const get = () => fetch(`http://127.0.0.1:${port}`,{headers:{authorization:`Bearer ${token}`,accept:'text/event-stream'}});
  return {call,request,get,advance:(ms=3_600_000) => {time += ms;}};
}
const rpc = (name:string,args:unknown={}) => ({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
describe('restricted correction transport',() => {
  it('trusted dispatch shares busy occupancy between direct Claude and interim HTTP without another admission',async()=>{
    let release!:(value:unknown)=>void;const held=new Promise(resolve=>release=resolve),call=vi.fn(()=>held),dispatch=dispatchImplementation.createCorrectionDispatch({call,close:async()=>{}}),f=await fixture(true,dispatch);
    const original=dispatch.call('review_snapshot',{stream_id:'00000000-0000-4000-8000-000000000001'});await Promise.resolve();const overlap=await (await f.request(rpc('review_capabilities'))).json() as any;expect(overlap.error).toEqual({code:-32000,message:'writer_busy; defer'});expect(call).toHaveBeenCalledTimes(1);
    release({host_revision:'a'.repeat(32)});await original;await dispatch.close();
  });
  it('performs no DB work for missing config, invalid auth or browser origins',async() => {
    const disabled = await fixture(false);
    expect((await disabled.request(rpc('review_capabilities'))).status).toBe(503);
    const f = await fixture(); f.advance();
    expect((await f.request(rpc('review_capabilities'),{authorization:'Bearer wrong'})).status).toBe(401);
    expect((await f.request(rpc('review_capabilities'),{origin:'https://evil.test'})).status).toBe(403);
    expect(f.call).not.toHaveBeenCalled(); expect(disabled.call).not.toHaveBeenCalled();
  });
  it('negotiates protocol and exposes only the fixed tools',async() => {
    const f = await fixture();
    const init = await f.request({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25'}});
    expect((await init.json() as any).result.protocolVersion).toBe('2025-11-25');
    // The id is echoed in the reply. The largest the server accepts serializes to 102 bytes, as 100 ASCII characters do;
    // an id that escapes or encodes to more is refused, so tools/list stays under 16 KiB with any accepted id (Codex rounds
    // 9 and 10 of #1516).
    const ping = async (id:unknown) => (await f.request({jsonrpc:'2.0',id,method:'ping'})).status;
    for (const id of ['x'.repeat(100),'な'.repeat(33),'"'.repeat(50),7,-1.2345678901234567e-300]) expect(await ping(id)).toBe(200);
    for (const id of ['x'.repeat(101),'\u0000'.repeat(17),'\u0000'.repeat(100),'な'.repeat(34),'"'.repeat(51),'🦑'.repeat(26)]) expect(await ping(id)).toBe(400);
    const list = await f.request({jsonrpc:'2.0',id:'x'.repeat(100),method:'tools/list'});
    const data = await list.json() as any;
    expect(data.result.tools.map((x:{name:string}) => x.name)).toEqual(Object.keys(schemas));
    expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThan(16384);
    expect(toolDefinitions.every(x => x.inputSchema.additionalProperties === false)).toBe(true);
    // Compact but equivalent: a nullable enum still accepts null, and annotations keep their meaning (MCP defaults left out).
    const profile = (toolDefinitions.find(x => x.name === 'review_external_identity')!.inputSchema as any).properties.value.properties;
    expect(profile.secondary_platform).toEqual({ type: ['string','null'], enum: ['youtube','twitch',null] });
    expect(profile.display_name.type).toEqual(['string','null']);
    const roster = toolDefinitions.find(x => x.name === 'review_tournament_roster')!;
    expect((roster.inputSchema as any).properties.sources.items.format).toBe('uri');
    expect(roster.description).toMatch(/upsert needs members and sources/);
    const hints = (name: string) => ({ readOnlyHint:false, destructiveHint:true, idempotentHint:false, openWorldHint:true, ...toolDefinitions.find(x => x.name === name)!.annotations });
    expect(toolDefinitions.find(x => x.name === 'review_snapshot')!.annotations).toEqual({ readOnlyHint:true, openWorldHint:false });
    expect(hints('review_collaborator')).toMatchObject({ readOnlyHint:false, destructiveHint:true, idempotentHint:true, openWorldHint:false });
    expect(hints('review_alert')).toMatchObject({ readOnlyHint:false, destructiveHint:true, idempotentHint:false, openWorldHint:true });
    expect(f.call).not.toHaveBeenCalled();
  });
  it('allows installation and six tool-loader connections before the first DB call',async() => {
    const f = await fixture();
    // Each independent client initializes, sends its notification, attempts the
    // optional SSE GET, lists schemas, and pings before invoking a named tool.
    for (let i=0;i<7;i++) {
      expect((await f.request({jsonrpc:'2.0',id:i,method:'initialize',params:{protocolVersion:'2025-06-18'}})).status).toBe(200);
      expect((await f.request({jsonrpc:'2.0',method:'notifications/initialized'})).status).toBe(202);
      expect((await f.get()).status).toBe(405);
      const listed = await (await f.request({jsonrpc:'2.0',id:i,method:'tools/list'})).json() as any;
      expect(listed.result.tools).toHaveLength(Object.keys(schemas).length);
      expect((await f.request({jsonrpc:'2.0',id:i,method:'ping'})).status).toBe(200);
    }
    expect(f.call).not.toHaveBeenCalled();
    expect((await (await f.request(rpc('review_capabilities'))).json() as any).result).toBeDefined();
    expect(f.call).toHaveBeenCalledTimes(1);
  });
  it('bounds discovery independently, returns its real retry delay, and refills',async() => {
    const f = await fixture();
    for (let i=0;i<8;i++) expect((await f.request({jsonrpc:'2.0',id:i,method:'tools/list'})).status).toBe(200);
    const limited = await f.request({jsonrpc:'2.0',id:9,method:'tools/list'});
    expect(limited.status).toBe(429); expect(limited.headers.get('retry-after')).toBe('150');
    expect((await limited.json() as any).error.data.retryAfterSeconds).toBe(150);
    f.advance(150_000);
    expect((await f.request({jsonrpc:'2.0',id:10,method:'tools/list'})).status).toBe(200);
    // Metadata requests do not spend the DB-call bucket.
    expect((await (await f.request(rpc('review_capabilities'))).json() as any).result).toBeDefined();
    expect(f.call).toHaveBeenCalledTimes(1);
  });
  it('bounds transport bursts without extending the delay on rejected retries',async() => {
    const f = await fixture();
    for (let i=0;i<120;i++) expect((await f.request({jsonrpc:'2.0',id:i,method:'ping'})).status).toBe(200);
    const limited = await f.request({jsonrpc:'2.0',id:61,method:'ping'});
    expect(limited.status).toBe(429); expect(limited.headers.get('retry-after')).toBe('15');
    f.advance(10_000);
    expect((await f.request({jsonrpc:'2.0',id:62,method:'ping'})).headers.get('retry-after')).toBe('5');
    f.advance(5_000);
    expect((await f.request({jsonrpc:'2.0',id:63,method:'ping'})).status).toBe(200);
    expect(f.call).not.toHaveBeenCalled();
  });
  it('rejects SQL tools, extra fields and oversized requests before DB access',async() => {
    const f = await fixture(); f.advance();
    expect((await (await f.request(rpc('execute_sql',{query:'delete from stream'}))).json() as any).error.code).toBe(-32602);
    expect((await (await f.request(rpc('review_capabilities',{query:'select 1'}))).json() as any).error.code).toBe(-32602);
    expect((await f.request(rpc('review_capabilities',{x:'a'.repeat(17000)}))).status).toBe(413);
    expect(f.call).not.toHaveBeenCalled();
  });
  it('fits a full 32-correction sweep immediately after restart and MCP setup',async() => {
    const f = await fixture();
    for (let i=0;i<7;i++) {
      await f.request({jsonrpc:'2.0',id:i,method:'initialize'});
      await f.request({jsonrpc:'2.0',method:'notifications/initialized'});
      await f.get();
      await f.request({jsonrpc:'2.0',id:i,method:'tools/list'});
    }
    expect((await (await f.request(rpc('review_capabilities'))).json() as any).result).toBeDefined();
    for (let i=0;i<32;i++) {
      const stream_id = `00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
      expect((await (await f.request(rpc('review_snapshot',{stream_id}))).json() as any).result).toBeDefined();
      const args = {stream_id,host_revision:'a'.repeat(32),raw_name:'Guest',expected:null,
        value:{matched_channel_id:'00000000-0000-4000-8000-000000000100',external_streamer_id:null,review_status:'approved'},reason:'Verified POV'};
      expect((await (await f.request(rpc('review_collaborator',args))).json() as any).result).toBeDefined();
    }
    expect(f.call).toHaveBeenCalledTimes(65);
  });
  it('returns the exact durable budget and reset time without hiding it as a database error',async() => {
    const f = await fixture();
    f.call.mockRejectedValueOnce(new CorrectionBudgetError({admitted:false,bucket:'snapshots',period:'hour',
      limit:64,remaining:0,required:1,retryAt:'1970-01-01T01:00:00Z'}));
    const response = await f.request(rpc('review_snapshot',{stream_id:'00000000-0000-4000-8000-000000000001'}));
    expect(response.headers.get('retry-after')).toBe('3600');
    const failure=(await response.json() as any).error;
    expect(failure.message).toContain('snapshots/hour; limit=64; remaining=0; required=1; retryAt=1970-01-01T01:00:00Z');
    expect(failure).toMatchObject({code:-32000,data:{
      bucket:'snapshots',period:'hour',limit:64,remaining:0,retryAfterSeconds:3600}});
  });
});
