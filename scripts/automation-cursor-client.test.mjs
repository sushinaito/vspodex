import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {CLIENT,CLIENT_PROTOCOL as protocol,CLIENT_TOKEN as token,requestBytes,cursorClientFixture} from './test-helpers/cursor-client-fixture.mjs';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const owner={batch_id:id(700),owner_id:id(600)};
const limits={input:1049600,output:65536};
const good=JSON.stringify({protocol,result:false});
const error=(result,outcome)=>{assert.equal(result.stdout,'');assert.equal(result.signal,null);assert.notEqual(result.code,0);const e=JSON.parse(result.stderr);assert.equal(e.outcome,outcome);assert.equal(e.retry,false);assert.ok(!result.stderr.includes(token));assert.ok(!result.stderr.includes('private-secret'));return e;};

test('native reviewer CLI finite HTTPS transport, no fallback and no implicit replay',async t=>{
  let calls=0,bytes=0,handle=()=>{},seen=[];
  const f=await cursorClientFixture(async(req,res)=>{calls++;let body=Buffer.alloc(0);for await(const part of req)body=Buffer.concat([body,part]);bytes+=body.length;seen.push({url:req.url,method:req.method,headers:req.headers,body});await handle(req,res,body);});
  const reset=()=>{calls=bytes=0;seen=[];handle=(_req,res)=>{res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(good);};};
  try{
    await t.test('pair request fixes three UUIDs and batch ownership before its single HTTPS call',async()=>{
      reset();const pair={...owner,stream_id:id(1),external_id:id(2),peer_id:id(3)};
      for(const bad of [{...pair,external_id:'bad'},{...pair,peer_id:null},{...pair,run_id:id(4)},{...pair,suspects:[id(2)]}])error(await f.run(requestBytes('party_recheck',bad)),'not_attempted');
      assert.equal(calls,0);const input=requestBytes('party_recheck',pair),result=await f.run(input);
      assert.equal(result.code,0,result.stderr);assert.equal(calls,1);assert.deepEqual(seen[0].body,input);
    });
    await t.test('one explicit operation sends one authenticated POST and preserves lossless raw bytes',async()=>{
      reset();const wire=' {"protocol":"'+protocol+'","result":{"rows":[{"id":"'+id(1)+'","raw_json":"{\\"n\\":9007199254740993,\\"tiny\\":0.0000000000000000001}","updated_at":"2026-09-28T15:30:00.123456Z","name":"配信 🎮"}],"column_types":{"id":"uuid","raw_json":"jsonb","updated_at":"timestamp with time zone","name":"text"},"next":null}} ';
      handle=(_req,res)=>{res.writeHead(200,{'content-type':'application/json; charset=utf-8'});const b=Buffer.from(wire);for(let i=0;i<b.length;i+=3)res.write(b.subarray(i,i+3));res.end();};
      const input=requestBytes('read',{...owner,query:{table:'stream',columns:['id','title'],limit:1}});
      const result=await f.run(input,{env:{DATABASE_URL:'postgres://private-secret',HTTPS_PROXY:'https://private-secret.invalid'}});
      assert.equal(result.code,0,result.stderr);assert.equal(result.stderr,'');assert.equal(result.stdout,wire+'\n');assert.equal(calls,1);assert.equal(bytes,input.length);assert.deepEqual(seen[0].body,input);
      assert.equal(seen[0].url,'/internal/cursor-review');assert.equal(seen[0].method,'POST');assert.equal(seen[0].headers.authorization,'Bearer '+token);assert.equal(seen[0].headers['content-type'],'application/json');assert.equal(seen[0].headers['accept-encoding'],'identity');for(const k of ['origin','cookie','referer','proxy-authorization'])assert.equal(seen[0].headers[k],undefined);
    });
    await t.test('configuration rejects insecure or ambiguous destinations and never echoes secrets',async()=>{
      reset();for(const env of [{CURSOR_REVIEW_URL:undefined},{CURSOR_REVIEW_URL:f.url.replace('https:','http:')},{CURSOR_REVIEW_URL:f.url+'?private-secret=1'},{CURSOR_REVIEW_URL:f.url+'#private-secret'},{CURSOR_REVIEW_URL:f.url.replace('127.0.0.1','private-secret@127.0.0.1')},{CURSOR_REVIEW_URL:f.url.replace('cursor-review','d1-sql')},{CURSOR_REVIEW_TOKEN:undefined},{CURSOR_REVIEW_TOKEN:'short-private-secret'},{CURSOR_REVIEW_TOKEN:'x'.repeat(513)},{CURSOR_REVIEW_TOKEN:'x'.repeat(32)+'\n'}])error(await f.run(requestBytes('capabilities'),{env}),'not_attempted');assert.equal(calls,0);
      error(await f.run(requestBytes('capabilities'),{args:['private-secret']}),'not_attempted');assert.equal(calls,0);
    });
    await t.test('malformed UTF8,JSON,surrogates,unsafe numbers and unsupported authority fail before HTTP',async()=>{
      reset();const bad=[Buffer.from([0xff]),Buffer.from('{private-secret'),Buffer.from('[]'),requestBytes('execute_sql',{sql:'SELECT private-secret'}),requestBytes('capabilities',{role:'postgres'}),requestBytes('capabilities',{protocol:'other'}),requestBytes('claim',{...owner,owner_id:'wrong'}),requestBytes('finish',{...owner,succeeded:'true'}),requestBytes('read',{...owner,query:{text:'\ud800'}}),requestBytes('read',{...owner,query:{value:9007199254740992}}),requestBytes('read',{...owner,query:{value:'\0'}}),requestBytes('mutate',{...owner,mutations:Array(49).fill({})}),requestBytes('create_event',{...owner,event:{},members:Array(65).fill({})}),requestBytes('find_collaborators',{...owner,stream_id:id(1),suspects:[id(1),id(2),id(3)]}),requestBytes('read',{...owner,query:[]}),requestBytes('upsert_twitch',{...owner,evidence:[]}),requestBytes('upsert_twitch',{...owner,evidence:{},role:'grok_second_pass'})];
      for(const input of bad)error(await f.run(input),'not_attempted');assert.equal(calls,0);
    });
    await t.test('request bytes are bounded before dispatch and the exact boundary is not silently truncated',async()=>{
      reset();const input=requestBytes('read',{...owner,query:{padding:''}}),over=Buffer.concat([input,Buffer.alloc(limits.input-input.length+1,32)]);error(await f.run(over),'not_attempted');assert.equal(calls,0);
      const exact=over.subarray(0,limits.input);const result=await f.run(exact);assert.equal(result.code,0,result.stderr);assert.equal(calls,1);assert.deepEqual(seen[0].body,exact);
    });
    await t.test('TLS verifies both trust and host even when a caller tries to disable it globally',async()=>{
      reset();error(await f.run(requestBytes('capabilities'),{env:{NODE_TLS_REJECT_UNAUTHORIZED:'0'}}),'not_attempted');
      error(await f.run(requestBytes('capabilities'),{env:{NODE_EXTRA_CA_CERTS:undefined}}),'unknown');
      const wrongHost=await cursorClientFixture(()=>{calls++;},{names:'DNS:not-the-endpoint.invalid'});try{error(await wrongHost.run(requestBytes('capabilities')),'unknown');}finally{await wrongHost.close();}assert.equal(calls,0);
    });
    await t.test('redirects are unknown and never followed or sent the token',async()=>{
      reset();handle=(_req,res)=>{res.writeHead(307,{location:f.url+'?private-secret=redirect','content-type':'application/json'});res.end('{"error":"private-secret"}');};error(await f.run(requestBytes('mutate',{...owner,mutations:[{}]})),'unknown');assert.equal(calls,1);
    });
    await t.test('known pre-execution rejection is safe and never automatically retried',async()=>{
      for(const [status,message]of [[401,'unauthorized'],[403,'review_report_only'],[400,'invalid_review_operation'],[413,'request_limit'],[429,'review_busy; defer'],[503,'cursor_reviewer_disabled']]){
        reset();handle=(_req,res)=>{res.writeHead(status,{'content-type':'application/json','retry-after':'0'});res.end(JSON.stringify({error:message}));};const e=error(await f.run(requestBytes('finish',{...owner,succeeded:false})),'rejected');assert.equal(e.status,status);assert.equal(calls,1);
      }
    });
    await t.test('server errors,ambiguous rejections and lost responses remain unknown without leaking raw diagnostics',async()=>{
      for(const mode of ['500','foreign403','lost','partial']){
        reset();handle=(req,res)=>{if(mode==='lost'){req.socket.destroy();return;}res.writeHead(mode==='500'?500:mode==='foreign403'?403:200,{'content-type':'application/json'});if(mode==='partial'){res.write('{"protocol":"'+protocol+'","result":');setImmediate(()=>req.socket.destroy());return;}res.end('{"error":"postgres://private-secret SELECT * FROM private"}');};error(await f.run(requestBytes('finish',{...owner,succeeded:false})),'unknown');assert.equal(calls,1);
      }
    });
    await t.test('invalid successful envelopes,encoding and UTF8 never reach stdout',async()=>{
      const shapes=[['application/json',undefined,'{'],['application/json',undefined,JSON.stringify({protocol:'wrong',result:true})],['application/json',undefined,JSON.stringify({protocol})],['application/json',undefined,JSON.stringify({protocol,result:true,error:'private-secret'})],['text/html',undefined,'private-secret'],['application/json','gzip',good],['application/json',undefined,Buffer.from([0xff])],['application/json',undefined,'{"protocol":"'+protocol+'","result":"\\ud800"}']];
      for(const [type,encoding,body]of shapes){reset();handle=(_req,res)=>{res.writeHead(200,{'content-type':type,...(encoding?{'content-encoding':encoding}:{})});res.end(body);};error(await f.run(requestBytes('finish',{...owner,succeeded:false})),'unknown');assert.equal(calls,1);}
    });
    await t.test('declared and streamed oversized UTF8 responses fail intact, exact64KiB succeeds',async()=>{
      const prefix='{"protocol":"'+protocol+'","result":"',suffix='"}';const exact=prefix+'x'.repeat(limits.output-Buffer.byteLength(prefix+suffix))+suffix;
      for(const [body,length]of [[exact,undefined],[exact+' ',undefined],['x',String(limits.output+1)],[JSON.stringify({protocol,result:'界'.repeat(22000)}),undefined]]){
        reset();handle=(_req,res)=>{res.writeHead(200,{'content-type':'application/json',...(length?{'content-length':length}:{})});if(!length)res.write(body);res.end(length?body:undefined);};const r=await f.run(requestBytes('scope',owner));if(body===exact&&!length){assert.equal(r.code,0,r.stderr);assert.equal(r.stdout,exact+'\n');}else error(r,'unknown');assert.equal(calls,1);
      }
    });
    await t.test('false finish and unavailable claim remain explicit outcomes, not fabricated success',async()=>{
      reset();assert.equal((await f.run(requestBytes('finish',{...owner,succeeded:false}))).stdout,good+'\n');handle=(_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({protocol,result:{status:'unavailable'}}));};const r=await f.run(requestBytes('claim',owner));assert.equal(r.code,0,r.stderr);assert.equal(JSON.parse(r.stdout).result.status,'unavailable');assert.equal(calls,2);
    });
    await t.test('total deadline interrupts a stalled response; module import and pre-abort are inert',async()=>{
      reset();handle=()=>{};const module=JSON.stringify(pathToFileURL(CLIENT).href);
      const run=code=>f.run('',{nodeArgs:['--input-type=module','--eval',code]});
      const result=await run(`import {requestCursorReview} from ${module};try{await requestCursorReview(Buffer.from(${JSON.stringify(requestBytes('scope',owner).toString())}),{url:process.env.CURSOR_REVIEW_URL,token:process.env.CURSOR_REVIEW_TOKEN,deadlineMs:150});process.exitCode=7;}catch(e){process.stderr.write(JSON.stringify(e.toJSON()));process.exitCode=1;}`);error(result,'unknown');assert.equal(calls,1);
      const n=calls;const imported=await run(`await import(${module});`);assert.equal(imported.code,0,imported.stderr);assert.equal(calls,n);
      const aborted=await run(`import {requestCursorReview} from ${module};try{await requestCursorReview(Buffer.from(${JSON.stringify(requestBytes('scope',owner).toString())}),{url:process.env.CURSOR_REVIEW_URL,token:process.env.CURSOR_REVIEW_TOKEN,signal:AbortSignal.abort('private-secret')});}catch(e){process.stderr.write(JSON.stringify(e.toJSON()));process.exitCode=1;}`);error(aborted,'not_attempted');assert.equal(calls,n);
    });
    await t.test('CLI stdin has a finite deadline before any connection',async()=>{reset();const start=Date.now();error(await f.run(null),'not_attempted');assert.ok(Date.now()-start<10000);assert.equal(calls,0);});
  }finally{await f.close();}
});
