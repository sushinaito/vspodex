import {expect,it} from 'vitest';
const implementation:Record<string,any>=await import(/* @vite-ignore */ './'+'claude-review-report').catch(()=>({}));
const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),hash=(n:string)=>n.repeat(64),revision='a'.repeat(32);
const original=[{stream_id:id(1),phase:'live',host_revision:revision}];
const approved={raw_name:'Guest',matched_channel_id:id(2),external_streamer_id:null,review_status:'approved'};
const sources=[{ref:hash('b'),stream_id:id(1),kind:'evidence',capturedAtMs:1,acquisitionSeq:1,data:{phase:'live',host_revision:revision,chips:[approved],chips_truncated:false}},{ref:hash('c'),stream_id:id(1),kind:'identity',capturedAtMs:2,acquisitionSeq:2,data:{matches:[{id:id(2)}]}},{ref:hash('d'),stream_id:id(1),kind:'snapshot',capturedAtMs:3,acquisitionSeq:3,data:{host_revision:revision,raw_name:'Guest',collaborator:{matched_channel_id:id(2),external_streamer_id:null,review_status:'approved'}}}];
const entry=()=>({stream_id:id(1),phase:'live',host_revision:revision,status:'accounted',reason:'Explicit same-broadcast text',participation_resolved:true,evidence_refs:[hash('b'),hash('d')],partners:[{raw_name:'Guest',identity_id:id(2),decision:'approve',participation_refs:[hash('b')],identity_refs:[hash('c')],reason:'Source-supported'}],unresolved:[]});
const response=(cases:unknown[])=>({status:'response',stopReason:'end_turn',content:[{type:'text',text:JSON.stringify({protocol:'claude-collab-v0-report',cases})}]});
const assess=(extra:Record<string,unknown>={})=>implementation.assessClaudeCollabReport({records:original,response:response([entry()]),sources,corrections:[],blockers:[],...extra});
it('accounts only the original collaborator stage and never grants full-review finish',()=>{const r=assess();expect(r).toHaveLength(1);expect(r[0]).toMatchObject({streamId:id(1),phase:'live',hostRevision:revision,outcome:'complete',fullReviewComplete:false});});
it('truncated or unqualified chip projections cannot account only the returned subset',()=>{
 for(const chips_truncated of [true,undefined,null,'false',0])expect(assess({sources:sources.map(s=>{if(s.kind!=='evidence')return s;const data:Record<string,unknown>={...s.data};delete data.chips_truncated;if(chips_truncated!==undefined)data.chips_truncated=chips_truncated;return {...s,data};})})[0].outcome).toBe('pending');
 expect(assess({sources:sources.map(s=>s.kind==='evidence'?{...s,data:{...s.data,projection_partial:true,complete:false}}:s)})[0].outcome).toBe('complete');
});
it('does not borrow live evidence for an original scheduled obligation with the same stream and revision',()=>{
 const records=[{...original[0],phase:'scheduled'}],cases=[{...entry(),phase:'scheduled'}];
 expect(assess({records,response:response(cases)})[0].outcome).toBe('pending');
 expect(assess({sources:sources.map(s=>s.kind==='evidence'?{...s,data:{...s.data,phase:'scheduled'}}:s)})[0].outcome).toBe('pending');
});
it('keeps missing, duplicate, out-of-scope and altered phase/revision reports pending',()=>{
 for(const cases of [[],[entry(),entry()],[{...entry(),stream_id:id(9)}],[{...entry(),phase:'scheduled'}],[{...entry(),host_revision:'f'.repeat(32)}]])expect(assess({response:response(cases)})[0].outcome).toBe('pending');
});
it('rejects model-minted, other-stream and identity-free participation references',()=>{
 for(const bad of [{...entry(),evidence_refs:[hash('e')]},{...entry(),partners:[{...entry().partners[0],identity_refs:[]}]},{...entry(),partners:[{...entry().partners[0],participation_refs:[]}]},{...entry(),participation_resolved:false}])expect(assess({response:response([bad])})[0].outcome).toBe('pending');
 expect(assess({sources:sources.map(s=>({...s,stream_id:id(9)}))})[0].outcome).toBe('pending');
});
it('does not erase existing chips, missing visuals or writer deferral with an accounted model claim',()=>{
 expect(assess({sources:sources.map(s=>s.kind==='evidence'?{...s,data:{host_revision:revision,chips:[{raw_name:'Omitted'}]}}:s)})[0].outcome).toBe('pending');
 for(const reason of ['writer_busy; defer','capture_unavailable','stale'])expect(assess({blockers:[{stream_id:id(1),reason}]})[0]).toMatchObject({outcome:'pending'});
});
it('requires actual acknowledged corrections and exact current narrow readback',()=>{
 const link={matched_channel_id:id(2),external_streamer_id:null,review_status:'approved'},correction={stream_id:id(1),raw_name:'Guest',intended:link,ack:{status:'applied',changed:1},readback:{host_revision:revision,collaborator:link}};
 expect(assess({corrections:[correction]})[0].outcome).toBe('complete');
 for(const c of [{...correction,ack:{status:'unknown',changed:0}},{...correction,readback:null},{...correction,readback:{host_revision:'e'.repeat(32),collaborator:link}},{...correction,readback:{host_revision:revision,collaborator:null}}])expect(assess({corrections:[c]})[0].outcome).toBe('pending');
});
it('a later actual named interim snapshot supersedes old approved correction readback regardless of wall clock or array order',()=>{
 const link={matched_channel_id:id(2),external_streamer_id:null,review_status:'approved'},correction={stream_id:id(1),raw_name:'Guest',intended:link,ack:{status:'applied',changed:1},readback:{host_revision:revision,collaborator:link}};
 const later={...sources[2],ref:hash('e'),acquisitionSeq:4,capturedAtMs:1,data:{host_revision:revision,raw_name:'Guest',collaborator:{...link,review_status:'rejected'}}};
 for(const receipts of [[...sources,later],[later,...sources]]){
  const result=assess({sources:receipts,corrections:[correction]})[0];expect(result.outcome).toBe('pending');expect(JSON.parse(result.report).corrections).toEqual([correction]);
 }
});
it('ambiguous or malformed host acquisition order and a superseding source revision cannot certify complete',()=>{
 for(const seq of [undefined,0,-1,1.5,'3']){
  const receipts=sources.map(s=>{if(s.kind!=='snapshot')return s;const copy:Record<string,unknown>={...s};if(seq===undefined)delete copy.acquisitionSeq;else copy.acquisitionSeq=seq;return copy;});
  expect(assess({sources:receipts})[0].outcome).toBe('pending');
 }
 for(const later of [
  {...sources[2],ref:hash('e'),acquisitionSeq:3},
  {...sources[2],ref:hash('d'),acquisitionSeq:4},
  {...sources[2],ref:'invalid',acquisitionSeq:4,data:{...sources[2]!.data,raw_name:'Other'}},
  {...sources[2],ref:hash('e'),acquisitionSeq:4,data:{...sources[2]!.data,host_revision:'e'.repeat(32)}},
 ])expect(assess({sources:[...sources,later]})[0].outcome).toBe('pending');
});
it('latest intended correction must match latest actual snapshot while a later valid correction supersedes historical intent',()=>{
 const link={matched_channel_id:id(2),external_streamer_id:null,review_status:'approved'},rejected={...link,review_status:'rejected'};
 const first={stream_id:id(1),raw_name:'Guest',intended:link,ack:{status:'applied',changed:1},readback:{host_revision:revision,collaborator:link}};
 const interim={...sources[2],ref:hash('e'),acquisitionSeq:4,data:{host_revision:revision,raw_name:'Guest',collaborator:rejected}};
 const cases=[{...entry(),partners:[{...entry().partners[0],decision:'reject'}]}];
 expect(assess({response:response(cases),sources:[...sources,interim],corrections:[first]})[0].outcome).toBe('pending');
 const second={...first,intended:rejected,readback:{host_revision:revision,collaborator:rejected}},latest={...interim,ref:hash('f'),acquisitionSeq:5};
 const result=assess({response:response(cases),sources:[latest,...sources,interim],corrections:[first,second]})[0];
 expect(result.outcome).toBe('complete');expect(JSON.parse(result.report).corrections).toEqual([first,second]);
});
it('cannot use an unrelated identity result or an unwritten approval as an accounted repair',()=>{
 expect(assess({response:response([{...entry(),partners:[{...entry().partners[0],identity_id:id(9)}]}])})[0].outcome).toBe('pending');
 expect(assess({sources:sources.map(s=>s.kind==='evidence'?{...s,data:{host_revision:revision,chips:[]}}:s.kind==='snapshot'?{...s,data:{host_revision:revision,raw_name:'Guest',collaborator:null}}:s)})[0].outcome).toBe('pending');
});
it('rejects duplicate keys, formatted fences and oversized case JSON instead of counting text as coverage',()=>{
 for(const text of ['{"protocol":"claude-collab-v0-report","cases":[],"cases":'+JSON.stringify([entry()])+'}', '```json\n'+JSON.stringify({protocol:'claude-collab-v0-report',cases:[entry()]})+'\n```',JSON.stringify({protocol:'claude-collab-v0-report',cases:[{...entry(),reason:'x'.repeat(8192)}]})])expect(assess({response:{status:'response',stopReason:'end_turn',content:[{type:'text',text}]}})[0].outcome).toBe('pending');
});
it('bounds host-prefixed and joined pending reasons by UTF-8 bytes without breaking code points',()=>{
 const value={...entry(),status:'pending',reason:'あ'.repeat(133)};
 for(const extra of [{response:response([value])},{blockers:[{stream_id:id(1),reason:'🫠'.repeat(100)},{stream_id:id(1),reason:'あ'.repeat(133)}]}]){
  const record=assess(extra)[0];expect(record.outcome).toBe('pending');expect(Buffer.byteLength(record.reason,'utf8')).toBeLessThanOrEqual(400);expect(record.reason).not.toContain('\ufffd');expect(record.reason).not.toMatch(/[\uD800-\uDBFF]$/);
 }
});
it('preserves an acknowledged correction and known readback deferral when source metadata overflows the report',()=>{
 const receipts=Array.from({length:36},(_,n)=>({...sources[n%3],ref:(n+1).toString(16).padStart(64,'0'),acquisitionSeq:n+1}));
 const intended={matched_channel_id:id(2),external_streamer_id:null,review_status:'approved'},correction={stream_id:id(1),raw_name:'Guest',intended,ack:{status:'applied',changed:1},readback:null,readbackStatus:{status:'known_deferred',reason:'snapshot_budget_denied'}};
 const record=assess({sources:receipts,corrections:[correction]})[0],report=JSON.parse(record.report);
 expect(record.outcome).toBe('pending');expect(Buffer.byteLength(record.report,'utf8')).toBeLessThanOrEqual(8192);expect(report.corrections).toEqual([correction]);expect(report.correction_count).toBe(1);
});
it('reserves worst-case narrow correction audit before writes and defers at the bound',()=>{
 expect(typeof implementation.canRetainClaudeCorrectionAudit).toBe('function');
 const intended={matched_channel_id:id(2),external_streamer_id:null,review_status:'approved'},proposal={stream_id:id(1),raw_name:'あ'.repeat(100),intended};
 const retained:any[]=[];let accepted=0;
 while(implementation.canRetainClaudeCorrectionAudit(retained,proposal)){
  retained.push({...proposal,ack:{status:'applied',changed:1},readback:{host_revision:revision,collaborator:intended},readbackStatus:{status:'known_deferred',reason:'あ'.repeat(133)}});accepted++;expect(accepted).toBeLessThanOrEqual(32);
 }
 expect(accepted).toBeGreaterThan(0);expect(accepted).toBeLessThan(32);expect(implementation.canRetainClaudeCorrectionAudit(retained,proposal)).toBe(false);
 const record=assess({corrections:retained})[0],report=JSON.parse(record.report);expect(Buffer.byteLength(record.report,'utf8')).toBeLessThanOrEqual(8192);expect(report.corrections).toHaveLength(accepted);expect(report.corrections.every((c:any)=>c.ack.status==='applied'&&c.ack.changed===1&&c.intended.matched_channel_id===id(2))).toBe(true);
});
