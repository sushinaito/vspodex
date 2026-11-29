import {expect,it,vi} from 'vitest';
const implementation:Record<string,any>=await import(/* @vite-ignore */ './'+'claude-review-coordinator').catch(()=>({}));
const make=(options:unknown)=>implementation.createClaudeReviewCoordinator(options);
const sourceHash='a'.repeat(64),base=Date.UTC(2026,9,8,0);
function setup(extra:Record<string,unknown>={}){
 let now=base;const beginRun=vi.fn(async(input:any)=>({status:'admitted',runId:input.runId,role:input.role,startedMs:now,deadlineMs:now+240000}));
 const endRun=vi.fn(async()=>({status:'ended'})),peekWork=vi.fn(async()=>true),run=vi.fn(async()=>({unknown:false,complete:false}));
 const budget={beginRun,endRun},controller=make({enabled:true,budget,sourceHash,peekWork,run,now:()=>now,...extra});
 return {controller,beginRun,endRun,peekWork,run,at:(value:number)=>{now=value;}};
}
it('does no slot, database or model work when disabled',async()=>{const f=setup({enabled:false});await f.controller.tick();await f.controller.wake();expect(f.beginRun).not.toHaveBeenCalled();expect(f.run).not.toHaveBeenCalled();});
it('v0 runs only the hourly lifecycle backstop with no daily sweep or per-tick database call',async()=>{
 const f=setup();for(let hour=0;hour<24;hour++){f.at(base+hour*3600000);await f.controller.tick();await f.controller.tick();}
 expect(f.beginRun).toHaveBeenCalledTimes(24);expect(f.beginRun.mock.calls.filter(([r]:any)=>r.trigger==='hourly')).toHaveLength(24);
 expect(f.beginRun.mock.calls.filter(([r]:any)=>r.trigger==='daily')).toHaveLength(0);
 for(const [r]of f.beginRun.mock.calls)expect(r.sourceHash).toBe(sourceHash);
});
it('performs the deterministic empty-work check before inference and ends only its exact known run',async()=>{
 const peekWork=vi.fn(async()=>false),f=setup({peekWork});await f.controller.wake();expect(f.beginRun).toHaveBeenCalledOnce();expect(peekWork).toHaveBeenCalledOnce();expect(f.run).not.toHaveBeenCalled();expect(f.endRun).toHaveBeenCalledWith({runId:f.beginRun.mock.calls[0]![0].runId,outcome:'known'});
});
it('denied or unknown global admission never queries the work scope or dispatches inference',async()=>{
 for(const status of ['denied','unknown']){const f=setup({budget:{beginRun:vi.fn(async()=>({status})),endRun:vi.fn()}});await f.controller.wake();expect(f.peekWork).not.toHaveBeenCalled();expect(f.run).not.toHaveBeenCalled();expect(f.controller.status().blocked).toBe(true);}
});
it('retains an unknown tool/provider run and suppresses future immediate and scheduled work',async()=>{
 const run=vi.fn(async()=>({unknown:true,complete:false})),f=setup({run});await f.controller.wake();await f.controller.wake();await f.controller.tick();expect(run).toHaveBeenCalledOnce();expect(f.endRun).toHaveBeenCalledWith({runId:f.beginRun.mock.calls[0]![0].runId,outcome:'unknown'});expect(f.controller.status().blocked).toBe(true);
});
it('coalesces multiple actual worker notifications while one original run is active',async()=>{
 let release:()=>void=()=>{};let runs=0;const first=new Promise<void>(resolve=>{release=resolve;});
 const run=vi.fn(async()=>{if(++runs===1)await first;return {unknown:false,complete:false};}),f=setup({run});
 const actual=f.controller.wake();await vi.waitFor(()=>expect(run).toHaveBeenCalledOnce());const a=f.controller.wake(),b=f.controller.wake();release();await Promise.all([actual,a,b]);expect(run).toHaveBeenCalledTimes(2);expect(f.beginRun).toHaveBeenCalledTimes(2);
});
it('a late or malformed begin receipt cannot authorize a different or extended run',async()=>{
 for(const mutation of [(r:any)=>({...r,runId:'b'.repeat(36)}),(r:any)=>({...r,deadlineMs:base+240001}),(r:any)=>({...r,deadlineMs:base})]){
  const f=setup({budget:{beginRun:vi.fn(async(r:any)=>mutation({status:'admitted',runId:r.runId,role:r.role,startedMs:base,deadlineMs:base+240000})),endRun:vi.fn()}});await f.controller.wake();expect(f.peekWork).not.toHaveBeenCalled();expect(f.run).not.toHaveBeenCalled();expect(f.controller.status().blocked).toBe(true);
 }
});
it('an unknown accounting end is retained without retrying the original run',async()=>{
 const f=setup({budget:{beginRun:vi.fn(async(r:any)=>({status:'admitted',runId:r.runId,role:r.role,startedMs:base,deadlineMs:base+240000})),endRun:vi.fn(async()=>({status:'unknown'}))}});await f.controller.wake();await f.controller.wake();expect(f.run).toHaveBeenCalledOnce();expect(f.controller.status().blocked).toBe(true);
});
it('passes the original monotonic deadline captured before admission despite a wall-clock rollback',async()=>{
 let wall=base,mono=1000;const run=vi.fn(async(_original:any)=>({unknown:false,complete:false}));
 const budget={beginRun:vi.fn(async(r:any)=>{mono+=12000;wall-=3600000;return {status:'admitted',runId:r.runId,role:r.role,startedMs:base,deadlineMs:base+240000};}),endRun:vi.fn(async()=>({status:'ended'}))};
 const controller=make({enabled:true,budget,sourceHash,peekWork:async()=>true,run,now:()=>wall,monotonic:()=>mono});await controller.wake();expect(run).toHaveBeenCalledOnce();expect(run.mock.calls[0]![0].monotonicDeadline).toBe(241000);
});
it('reconsiders only known busy current slots once after five minutes without per-tick D1 calls',async()=>{
 const f=setup();f.beginRun.mockResolvedValueOnce({status:'denied',reason:'busy'}as any);await f.controller.tick();expect(f.beginRun).toHaveBeenCalledTimes(1);
 f.at(base+60000);await f.controller.tick();expect(f.beginRun).toHaveBeenCalledTimes(1);
 f.at(base+300000);await f.controller.tick();expect(f.beginRun).toHaveBeenCalledTimes(2);expect(f.beginRun.mock.calls[1]![0].trigger).toBe('hourly');
 f.at(base+600000);await f.controller.tick();expect(f.beginRun).toHaveBeenCalledTimes(2);
});
it('retries a still-busy slot at most once and never replays a prior-hour slot',async()=>{
 const f=setup();f.beginRun.mockImplementation(async()=>({status:'denied',reason:'busy'})as any);await f.controller.tick();f.at(base+300000);await f.controller.tick();expect(f.beginRun).toHaveBeenCalledTimes(2);f.at(base+900000);await f.controller.tick();expect(f.beginRun).toHaveBeenCalledTimes(2);f.at(base+3600000);await f.controller.tick();expect(f.beginRun).toHaveBeenCalledTimes(3);expect(f.beginRun.mock.calls[2]![0].slotMs).toBe(base+3600000);
});

it('suppresses both immediate and hourly admission after a daily cap until next UTC day',async()=>{
 const f=setup();f.beginRun.mockResolvedValueOnce({status:'denied',reason:'budget'}as any);await f.controller.wake();for(let n=0;n<100;n++){await f.controller.wake();await f.controller.tick();}expect(f.beginRun).toHaveBeenCalledTimes(1);f.at(base+86400000-1);await f.controller.wake();expect(f.beginRun).toHaveBeenCalledTimes(1);f.at(base+86400000);await f.controller.wake();expect(f.beginRun).toHaveBeenCalledTimes(2);expect(f.peekWork).toHaveBeenCalledOnce();
});
it('known busy admission defers notification bursts for five minutes and persistent holds inhibit',async()=>{
 const f=setup();f.beginRun.mockResolvedValueOnce({status:'denied',reason:'busy'}as any);await f.controller.wake();for(let n=0;n<100;n++)await f.controller.wake();expect(f.beginRun).toHaveBeenCalledTimes(1);f.at(base+300000-1);await f.controller.tick();expect(f.beginRun).toHaveBeenCalledTimes(1);f.at(base+300000);await f.controller.wake();expect(f.beginRun).toHaveBeenCalledTimes(2);
 for(const reason of ['disabled','capacity','clock','retained','replay']){const q=setup();q.beginRun.mockResolvedValueOnce({status:'denied',reason}as any);await q.controller.wake();for(let n=0;n<100;n++){await q.controller.wake();await q.controller.tick();}q.at(base+86400000);await q.controller.wake();expect(q.beginRun).toHaveBeenCalledTimes(1);expect(q.controller.status().blocked).toBe(true);expect(q.peekWork).not.toHaveBeenCalled();}
});
it('an impossible immediate slot denial inhibits further notifications',async()=>{
 const f=setup();f.beginRun.mockResolvedValueOnce({status:'denied',reason:'slot'}as any);await f.controller.wake();await f.controller.wake();expect(f.beginRun).toHaveBeenCalledTimes(1);expect(f.controller.status().blocked).toBe(true);
});
