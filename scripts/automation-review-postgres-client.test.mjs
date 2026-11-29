import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {execFileSync,spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {requestPostgresReview,PostgresReviewClientError} from './automation-review-postgres-client.mjs';

const CLIENT=fileURLToPath(new URL('./automation-review-postgres-client.mjs',import.meta.url));
const token='disposable-reviewer-token-'.repeat(3),proxyPassword='disposable-proxy-password';
const owner='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',batch='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const protocols={batch:'tsukimi-cursor-review/v1',scheduled:'tsukimi-scheduled-review/v1'};
const wire=(mode,operation,args={})=>Buffer.from(JSON.stringify({protocol:protocols[mode],operation,...args}));
const revision='d'.repeat(32),hosts=[{stream_id:owner,host_revision:revision}];
const query={table:'stream',columns:['id','host_revision'],where:[{column:'id',op:'eq',value:owner}],limit:1,after:null};
const event={id:batch,slug:'synthetic',title:'Synthetic',detection_method:'collab_overlap'};
const members=[{stream_id:owner,expected_event_id:null,expected_added_reason:null,expected_added_at:null}];
const twitch={host_id:owner,external_id:batch,broadcaster_id:'123',broadcast_id:'456',handle:'fixture_guest',started_at:'2026-10-04T12:00:00.123456Z',observed_at:'2026-10-04T12:01:00.123456Z',expected_updated_at:null,title:'Fixture',thumbnail_url:'https://images.example.invalid/frame.jpg'};

async function fixture({mode='batch',secureProxy=false,names='DNS:reviewer.fixture.invalid,DNS:localhost,IP:127.0.0.1',proxyStatus=200,proxyStall=false}={}) {
  const directory=mkdtempSync(join(tmpdir(),'postgres-review-client-'));
  const certificate=join(directory,'cert.pem'),key=join(directory,'key.pem'),config=join(directory,'openssl.cnf');
  writeFileSync(config,'[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=reviewer.fixture.invalid\n[ext]\nsubjectAltName='+names+'\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,digitalSignature,keyEncipherment\n');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',certificate,'-config',config,'-days','1'],{stdio:'ignore'});
  const ca=readFileSync(certificate),tls={key:readFileSync(key),cert:ca},sockets=new Set(),posts=[],connects=[];
  const track=socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));};
  let handler=(_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({protocol:protocols[mode],result:{status:'unavailable'}}));};
  const endpoint=https.createServer(tls,async(req,res)=>{let bytes=Buffer.alloc(0);for await(const part of req)bytes=Buffer.concat([bytes,part]);posts.push({url:req.url,method:req.method,headers:req.headers,body:bytes,sni:req.socket.servername});await handler(req,res,bytes);});
  endpoint.on('connection',track);endpoint.on('tlsClientError',()=>{});
  await new Promise(resolve=>endpoint.listen(0,'127.0.0.1',resolve));
  const proxy=secureProxy?https.createServer(tls):http.createServer();proxy.on('connection',track);proxy.on('tlsClientError',()=>{});
  proxy.on('connect',(req,socket,head)=>{
    connects.push({authority:req.url,headers:req.headers,sni:req.socket.servername,opaque:Buffer.alloc(0)});
    if(proxyStall)return;
    if(proxyStatus!==200){socket.end('HTTP/1.1 '+proxyStatus+' Proxy refused\r\nContent-Length: 0\r\n\r\n');return;}
    const seen=connects.at(-1),upstream=net.connect(endpoint.address().port,'127.0.0.1');track(upstream);
    upstream.on('error',()=>socket.destroy());socket.on('error',()=>upstream.destroy());
    upstream.once('connect',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);socket.on('data',part=>{seen.opaque=Buffer.concat([seen.opaque,part]);});socket.pipe(upstream);upstream.pipe(socket);});
  });
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  const route=mode==='batch'?'cursor-review':'scheduled-review';
  const url='https://reviewer.fixture.invalid:'+endpoint.address().port+'/internal/'+route;
  const proxyUrl=(secureProxy?'https://':'http://')+'localhost:'+proxy.address().port;
  const environment={[(mode==='batch'?'CURSOR':'SCHEDULED')+'_REVIEW_URL']:url,[(mode==='batch'?'CURSOR':'SCHEDULED')+'_REVIEW_TOKEN']:token,HTTPS_PROXY:proxyUrl,NO_PROXY:'*'};
  return {url,proxyUrl,ca,certificate,posts,connects,environment,handler(value){handler=value;},async cli(input,{args=['--mode',mode],env={},nodeArgs}={}){
    const child=spawn(process.execPath,nodeArgs??[CLIENT,...args],{env:{PATH:process.env.PATH,...environment,NODE_EXTRA_CA_CERTS:certificate,...env},stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='';child.stdout.on('data',part=>stdout+=part);child.stderr.on('data',part=>stderr+=part);child.stdin.on('error',()=>{});
    if(input!==null)child.stdin.end(input);
    const timer=setTimeout(()=>child.kill('SIGKILL'),25000);
    try{return await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal,stdout,stderr}));});}
    finally{clearTimeout(timer);child.stdin.destroy();}
  },async close(){for(const socket of sockets)socket.destroy();await Promise.all([new Promise(resolve=>endpoint.close(resolve)),new Promise(resolve=>proxy.close(resolve))]);rmSync(directory,{recursive:true,force:true});}};
}

test('one authenticated claim_ready POST crosses verified CONNECT TLS even with NO_PROXY=*',async()=>{
  const f=await fixture();
  try {
    const input=wire('batch','claim_ready',{owner_id:owner});
    const result=await requestPostgresReview(input,{mode:'batch',environment:{...f.environment,HTTPS_PROXY:f.proxyUrl.replace('://','://user:'+proxyPassword+'@')},ca:f.ca});
    assert.deepEqual(JSON.parse(result),{protocol:protocols.batch,result:{status:'unavailable'}});
    assert.equal(f.connects.length,1);assert.equal(f.posts.length,1);
    assert.equal(f.connects[0].authority,new URL(f.url).host);
    assert.equal(f.connects[0].headers.authorization,undefined);
    assert.equal(f.connects[0].headers['proxy-authorization'],'Basic '+Buffer.from('user:'+proxyPassword).toString('base64'));
    assert.ok(!f.connects[0].opaque.includes(Buffer.from(token)));
    assert.equal(f.posts[0].url,'/internal/cursor-review');assert.equal(f.posts[0].method,'POST');
    assert.equal(f.posts[0].sni,'reviewer.fixture.invalid');assert.equal(f.posts[0].headers.authorization,'Bearer '+token);
    assert.equal(f.posts[0].headers['proxy-authorization'],undefined);assert.deepEqual(f.posts[0].body,input);
  } finally {await f.close();}
});

for(const asynchronous of [false,true])test('successful PostgreSQL operation followed by '+(asynchronous?'asynchronous':'synchronous')+' stdout failure stays unknown with owner',async()=>{
  const f=await fixture(),input=wire('batch','claim_ready',{owner_id:owner});
  try {
      const fault=asynchronous?"process.stdout.write=function(_bytes,callback){queueMicrotask(()=>this.emit('error',Error('fixture output '+process.env.CURSOR_REVIEW_TOKEN)));return true;};":
        "process.stdout.write=function(){throw Error('fixture output '+process.env.CURSOR_REVIEW_TOKEN);};";
      const script="process.argv=[process.execPath,"+JSON.stringify(CLIENT)+",'--mode','batch'];"+fault+"await import("+JSON.stringify(pathToFileURL(CLIENT).href)+");";
      const result=await f.cli(input,{nodeArgs:['--input-type=module','-e',script]});
      assert.equal(result.code,3,result.stderr);assert.equal(result.stdout,'');
      assert.deepEqual(JSON.parse(result.stderr),{error:'review_output_failed',outcome:'unknown',retry:false,owner_id:owner});
      assert.ok(!result.stderr.includes(token));
    assert.equal(f.posts.length,1);assert.equal(f.connects.length,1);
  } finally {await f.close();}
});

test('overall cancellation interrupts pending receipt output with retained owner and no replay',async()=>{
  const f=await fixture();
  try {
    const fault="process.stdout.write=function(){queueMicrotask(()=>process.emit('SIGTERM'));return true;};";
    const script="process.argv=[process.execPath,"+JSON.stringify(CLIENT)+",'--mode','batch'];"+fault+"await import("+JSON.stringify(pathToFileURL(CLIENT).href)+");";
    const started=performance.now(),result=await f.cli(wire('batch','claim_ready',{owner_id:owner}),{nodeArgs:['--input-type=module','-e',script]});
    assert.equal(result.code,3,result.stderr);assert.equal(result.stdout,'');assert.equal(JSON.parse(result.stderr).owner_id,owner);
    assert.ok(performance.now()-started<1000,'overall abort must interrupt stdout');assert.equal(f.posts.length,1);
  } finally {await f.close();}
});

test('HTTPS CONNECT proxy verifies its own CA/SNI and preserves verified target TLS',async()=>{
  const f=await fixture({secureProxy:true});
  try {
    const result=await requestPostgresReview(wire('batch','claim_ready',{owner_id:owner}),{mode:'batch',environment:{...f.environment,HTTPS_PROXY:undefined,HTTP_PROXY:f.proxyUrl},ca:f.ca});
    assert.equal(JSON.parse(result).protocol,protocols.batch);
    assert.equal(f.connects.length,1);assert.equal(f.posts.length,1);
    assert.equal(f.connects[0].sni,'localhost');assert.equal(f.posts[0].sni,'reviewer.fixture.invalid');
  } finally {await f.close();}
});

test('wrong CA, hostname and disabled TLS cannot dispatch an application operation',async()=>{
  const f=await fixture();
  try {
    for(const options of [
      {environment:f.environment},
      {environment:{...f.environment,CURSOR_REVIEW_URL:f.url.replace('reviewer.fixture.invalid','wrong-host.fixture.invalid')},ca:f.ca},
      {environment:{...f.environment,NODE_TLS_REJECT_UNAUTHORIZED:'0'},ca:f.ca},
    ]) {
      await assert.rejects(requestPostgresReview(wire('batch','claim_ready',{owner_id:owner}),{mode:'batch',...options}),error=>{
        assert.ok(error instanceof PostgresReviewClientError);assert.equal(error.outcome,'not_attempted');
        assert.equal(error.toJSON().retry,false);assert.ok(!JSON.stringify(error.toJSON()).includes(token));return true;
      });
    }
    assert.equal(f.posts.length,0);assert.equal(f.connects.length,2);
  } finally {await f.close();}
});

test('CLI emits one complete receipt using only selected-role env and configured CA through inherited proxy',async()=>{
  const f=await fixture();
  try {
    const result=await f.cli(wire('batch','claim_ready',{owner_id:owner}));
    assert.equal(result.code,0,result.stderr);assert.equal(result.stderr,'');assert.equal(result.signal,null);
    assert.deepEqual(JSON.parse(result.stdout),{protocol:protocols.batch,result:{status:'unavailable'}});
    assert.equal(f.connects.length,1);assert.equal(f.posts.length,1);
    assert.ok(!result.stdout.includes(token));assert.ok(!result.stderr.includes(token));
  } finally {await f.close();}
});

test('fixed PostgreSQL typed operations preserve batch ownership and scheduled run context across both routes',async()=>{
  for(const mode of ['batch','scheduled']) {
    const f=await fixture({mode,secureProxy:mode==='scheduled'});
    try {
      const context=mode==='batch'?{batch_id:batch,owner_id:owner}:{run_id:owner};
      const operations=[
        ['capabilities',{}],['scope',context],['read',{...context,query}],
        ['lookup_identities',{...context,query:{table:'external_streamer',columns:['id'],terms:['配信'],fields:['display_name'],match:'contains'}}],
        ['find_collaborators',{...context,stream_id:owner,suspects:[batch]}],
        ['mutate',{...context,hosts,mutations:[{table:'stream_collaborator',operation:'update',key:{id:batch},values:{review_status:'approved'},expected:{review_status:'held'}}]}],
        ['classification',{...context,stream_id:owner,host_revision:revision,expected_revision:revision,reason:'Synthetic evidence',value:{stream_type:'game',game_canonical:null,resolved_topic_slug:null}}],
        ['create_event',{...context,hosts,event,members}],
        ['upsert_twitch',{...context,hosts,evidence:twitch}],
        ...(mode==='batch'?[['finish',{...context,succeeded:false}]]:[]),
      ];
      f.handler((_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({protocol:protocols[mode],result:{raw_json:'{"n":9007199254740993}',at:'2026-10-04T12:00:00.123456Z'}}));});
      for(const [operation,args]of operations){
        const input=wire(mode,operation,args),result=await requestPostgresReview(input,{mode,environment:f.environment,ca:f.ca});
        assert.equal(JSON.parse(result).result.raw_json,'{"n":9007199254740993}');assert.deepEqual(f.posts.at(-1).body,input);
      }
      assert.equal(f.posts.length,operations.length);assert.equal(f.connects.length,operations.length);
      assert.ok(f.posts.every(post=>post.url==='/internal/'+(mode==='batch'?'cursor-review':'scheduled-review')));
    } finally {await f.close();}
  }
});

test('canonical PostgreSQL query and event boundaries reject drift before admission',async()=>{
  const f=await fixture(),context={batch_id:batch,owner_id:owner};
  const identity={table:'channel',columns:['id'],terms:['Guest'],fields:['display_name'],match:'exact'};
  const bad=[
    wire('batch','read',{...context,query:{...query,where:[]}}),
    wire('batch','read',{...context,query:{...query,columns:Array.from({length:33},(_,i)=>'column_'+i)}}),
    wire('batch','lookup_identities',{...context,query:{...identity,table:'stream'}}),
    wire('batch','lookup_identities',{...context,query:{...identity,fields:['private_email']}}),
    wire('batch','lookup_identities',{...context,query:{...identity,fields:Array(10).fill('display_name')}}),
    wire('batch','lookup_identities',{...context,query:{...identity,fields:['display_name','display_name']}}),
    wire('batch','lookup_identities',{...context,query:{...identity,where:[{column:'id',op:'in',values:Array(64).fill(owner)},{column:'id',op:'in',values:Array(16).fill(owner)}]}}),
    wire('batch','mutate',{...context,hosts,mutations:[{table:'stream_collaborator',operation:'update',key:{id:batch},values:{review_status:'approved'},expected:{id:batch}}]}),
    wire('batch','mutate',{...context,hosts,mutations:[{table:'stream_collaborator',operation:'insert',values:{raw_name:{untrusted:'nested'}}}]}),
    wire('batch','create_event',{...context,hosts,event:{title:'Synthetic'},members}),
    wire('batch','create_event',{...context,hosts,event:{...event,detection_method:'manual'},members}),
    wire('batch','create_event',{...context,hosts,event,members:[{stream_id:owner}]}),
    wire('batch','create_event',{...context,hosts,event,members:[...members,...members]}),
  ];
  try {
    for(const input of bad)await assert.rejects(requestPostgresReview(input,{mode:'batch',environment:f.environment,ca:f.ca}),error=>error.outcome==='not_attempted');
    assert.equal(f.connects.length,0);assert.equal(f.posts.length,0);
  } finally {await f.close();}
});

test('only complete exact pre-execution server rejections are rejected without replay or unsafe errors',async()=>{
  const f=await fixture(),input=wire('batch','claim_ready',{owner_id:owner});
  const cases=[[400,'invalid_request'],[400,'invalid_review_operation'],[401,'unauthorized'],[403,'origin_not_allowed'],[404,'review_path_invalid'],[405,'post_required'],[413,'request_limit'],[415,'json_required'],[429,'review_busy; defer'],[503,'cursor_reviewer_disabled']];
  try {
    for(const [status,error]of cases){
      f.handler((_req,res)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify({error}));});
      await assert.rejects(requestPostgresReview(input,{mode:'batch',environment:f.environment,ca:f.ca}),failure=>{
        assert.deepEqual(failure.toJSON(),{error,outcome:'rejected',retry:false,status,owner_id:owner});return true;
      });
    }
    for(const value of [{error:'forbidden '+token},{error:'unauthorized',detail:token},{error:'scheduled_reviewer_disabled'}]){
      f.handler((_req,res)=>{res.writeHead(403,{'content-type':'application/json'});res.end(JSON.stringify(value));});
      await assert.rejects(requestPostgresReview(input,{mode:'batch',environment:f.environment,ca:f.ca}),failure=>{
        assert.equal(failure.outcome,'unknown');assert.equal(failure.owner_id,owner);assert.ok(!JSON.stringify(failure.toJSON()).includes(token));return true;
      });
    }
    assert.equal(f.posts.length,cases.length+3);assert.equal(f.connects.length,f.posts.length);
  } finally {await f.close();}
});

test('invalid authority, revisions, shapes and bounded query/mutation counts fail before proxy or POST',async()=>{
  const f=await fixture();
  const context={batch_id:batch,owner_id:owner};
  const bad=[
    wire('batch','claim_ready',{owner_id:[owner]}),wire('batch','claim_ready',{owner_id:owner,batch_id:batch}),
    wire('batch','scope',{...context,role:'postgres'}),wire('batch','party_recheck',context),wire('batch','execute_sql',{sql:'SELECT 1'}),
    wire('batch','read',{...context,query:{...query,limit:65}}),wire('batch','read',{...context,query:{...query,after:[owner]}}),
    wire('batch','read',{...context,query:{...query,where:Array(9).fill({column:'id',op:'eq',value:owner})}}),
    wire('batch','read',{...context,query:{...query,where:[{column:'id',op:'in',values:Array(65).fill(owner)}]}}),
    wire('batch','read',{...context,query:{...query,where:[{column:'id',op:'eq',value:9007199254740992}]}}),
    wire('batch','mutate',{...context,hosts:[{stream_id:owner,host_revision:[revision]}],mutations:[{table:'stream_collaborator',operation:'insert',values:{raw_name:'x'}}]}),
    wire('batch','mutate',{...context,hosts:[...hosts,...hosts],mutations:[{table:'stream_collaborator',operation:'insert',values:{raw_name:'x'}}]}),
    wire('batch','mutate',{...context,hosts,mutations:Array(49).fill({table:'stream_collaborator',operation:'insert',values:{raw_name:'x'}})}),
    wire('batch','mutate',{...context,hosts,mutations:[{table:'stream',operation:'delete',key:{id:owner},expected:{title:'x'}}]}),
    wire('batch','mutate',{...context,hosts,mutations:[{table:'stream_collaborator',operation:'update',key:{id:owner},values:{review_status:'approved'}}]}),
    wire('batch','classification',{...context,stream_id:owner,host_revision:revision,expected_revision:revision,reason:'test',value:{stream_type:'game',game_canonical:null,resolved_topic_slug:null,raw_json:{}}}),
    wire('batch','finish',{...context,succeeded:'true'}),Buffer.from([0xff]),Buffer.from('{'),
  ];
  try {
    for(const input of bad)await assert.rejects(requestPostgresReview(input,{mode:'batch',environment:f.environment,ca:f.ca}),error=>{
      assert.equal(error.outcome,'not_attempted');assert.equal(error.toJSON().retry,false);return true;
    });
    assert.equal(f.connects.length,0);assert.equal(f.posts.length,0);
  } finally {await f.close();}
});

test('exact request/response byte caps preserve full wire bytes and overflow never returns partial receipts',async()=>{
  const maximumRequest=1049600;
  for(const mode of ['batch','scheduled']){
    const f=await fixture({mode}),cap=mode==='batch'?65536:262144;
    const base=wire(mode,mode==='batch'?'claim_ready':'scope',mode==='batch'?{owner_id:owner}:{run_id:owner});
    const input=Buffer.concat([base,Buffer.alloc(maximumRequest-base.length,32)]);
    const receipt=JSON.stringify({protocol:protocols[mode],result:{text:'日本語'}});
    const exact=Buffer.concat([Buffer.from(receipt),Buffer.alloc(cap-Buffer.byteLength(receipt),32)]);
    try {
      f.handler((_req,res)=>{res.writeHead(200,{'content-type':'application/json','content-length':String(exact.length)});res.end(exact);});
      const result=await requestPostgresReview(input,{mode,environment:f.environment,ca:f.ca});
      assert.equal(Buffer.byteLength(result),cap);assert.equal(result,exact.toString());assert.deepEqual(f.posts[0].body,input);
      await assert.rejects(requestPostgresReview(Buffer.concat([input,Buffer.from(' ')]),{mode,environment:f.environment,ca:f.ca}),error=>error.outcome==='not_attempted'&&error.message==='review_request_limit');
      assert.equal(f.posts.length,1);
      for(const declared of [false,true]){
        f.handler((_req,res)=>{res.writeHead(200,{'content-type':'application/json',...(declared?{'content-length':String(cap+1)}:{})});res.write(exact);res.end(' ');});
        await assert.rejects(requestPostgresReview(base,{mode,environment:f.environment,ca:f.ca}),error=>{
          assert.equal(error.outcome,'unknown');assert.equal(error.toJSON().retry,false);if(mode==='batch')assert.equal(error.owner_id,owner);return true;
        });
      }
      assert.equal(f.posts.length,3);assert.equal(f.connects.length,3);
    } finally {await f.close();}
  }
});

test('lost, truncated, malformed, redirected and foreign responses stay unknown with no replay',async()=>{
  const f=await fixture(),input=wire('batch','claim_ready',{owner_id:owner});
  const json=value=>JSON.stringify(value),success={protocol:protocols.batch,result:{status:'claimed',batch_id:batch,stream_ids:[owner],lease_until:'2026-10-04T12:00:00.123456Z'}};
  const cases=[
    (_req,res)=>res.destroy(),
    (_req,res)=>{res.writeHead(200,{'content-type':'application/json','content-length':'500'});res.write('{"protocol":');setImmediate(()=>res.destroy());},
    (_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(Buffer.from([0xff]));},
    (_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end('{');},
    (_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(json({...success,protocol:protocols.scheduled}));},
    (_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(json({...success,detail:token}));},
    (_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(json({protocol:protocols.batch}));},
    (_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(json({protocol:protocols.batch,result:9007199254740992}));},
    (_req,res)=>{res.writeHead(200,{'content-type':'application/json','content-encoding':'gzip'});res.end(json(success));},
    (_req,res)=>{res.writeHead(200,{'content-type':'text/plain'});res.end(json(success));},
    (_req,res)=>{res.writeHead(302,{'content-type':'application/json',location:f.url});res.end(json(success));},
    (_req,res)=>{res.writeHead(500,{'content-type':'application/json'});res.end(json({error:'database password '+token}));},
  ];
  try {
    for(const handler of cases){
      f.handler(handler);
      await assert.rejects(requestPostgresReview(input,{mode:'batch',environment:f.environment,ca:f.ca}),error=>{
        assert.equal(error.outcome,'unknown');assert.equal(error.owner_id,owner);assert.equal(error.toJSON().retry,false);
        assert.ok(!JSON.stringify(error.toJSON()).includes(token));return true;
      });
    }
    assert.equal(f.posts.length,cases.length);assert.equal(f.connects.length,cases.length);
    f.handler(cases[1]);const cli=await f.cli(input);
    assert.equal(cli.code,3);assert.equal(cli.stdout,'');assert.equal(JSON.parse(cli.stderr).owner_id,owner);assert.ok(!cli.stderr.includes(token));
    assert.equal(f.posts.length,cases.length+1);
  } finally {await f.close();}
});

test('preabort, proxy refusal, proxy timeout and post deadline retain precise attempt outcomes',async()=>{
  const input=wire('batch','claim_ready',{owner_id:owner});
  for(const options of [{},{proxyStatus:407},{proxyStall:true}]){
    const f=await fixture(options);
    try {
      if(!Object.keys(options).length){
        const controller=new AbortController();controller.abort();
        await assert.rejects(requestPostgresReview(input,{mode:'batch',environment:f.environment,ca:f.ca,signal:controller.signal}),error=>error.outcome==='not_attempted');
        assert.equal(f.connects.length,0);
        f.handler(()=>{});const started=performance.now();
        await assert.rejects(requestPostgresReview(input,{mode:'batch',environment:f.environment,ca:f.ca,deadlineMs:150}),error=>error.outcome==='unknown'&&error.owner_id===owner&&error.message==='review_deadline');
        assert.ok(performance.now()-started<1500);assert.equal(f.posts.length,1);
      }else{
        await assert.rejects(requestPostgresReview(input,{mode:'batch',environment:f.environment,ca:f.ca,deadlineMs:150}),error=>error.outcome==='not_attempted'&&error.toJSON().retry===false);
        assert.equal(f.connects.length,1);assert.equal(f.posts.length,0);
      }
    } finally {await f.close();}
  }
});

test('CLI rejects unsafe environment, arguments and oversized stdin locally and bounds unattended stdin to five seconds',async()=>{
  const f=await fixture(),input=wire('batch','claim_ready',{owner_id:owner});
  try {
    const cases=[
      {args:['--mode','batch',token]},
      {env:{SCHEDULED_REVIEW_TOKEN:token}},
      {env:{DATABASE_URL:'postgres://private:'+token+'@localhost/private'}},
      {env:{CURSOR_REVIEW_DATABASE_URL:'postgres://private:'+token+'@localhost/private'}},
      {env:{PGPASSWORD:token}},
      {env:{SUPABASE_SERVICE_ROLE_KEY:token}},
      {env:{CURSOR_REVIEW_URL:f.url.replace('https:','http:')}},
      {env:{CURSOR_REVIEW_URL:f.url+'?token='+token}},
      {env:{CURSOR_REVIEW_TOKEN:'short'}},
      {env:{NODE_TLS_REJECT_UNAUTHORIZED:'0'}},
    ];
    for(const options of cases){const result=await f.cli(input,options);assert.equal(result.code,2);assert.equal(result.stdout,'');assert.equal(JSON.parse(result.stderr).outcome,'not_attempted');assert.ok(!result.stderr.includes(token));}
    const oversized=await f.cli(Buffer.alloc(1049601,32));assert.equal(oversized.code,2);assert.equal(JSON.parse(oversized.stderr).error,'review_request_limit');
    const started=performance.now(),idle=await f.cli(null);assert.equal(idle.code,2);assert.equal(JSON.parse(idle.stderr).error,'review_stdin_deadline');
    assert.ok(performance.now()-started>=4900);assert.ok(performance.now()-started<7000);
    assert.equal(f.connects.length,0);assert.equal(f.posts.length,0);
  } finally {await f.close();}
});

test('client import is inert and standard Node proxy opt-in cannot create a second CONNECT',async()=>{
  const f=await fixture();
  try {
    const imported=await f.cli('',{nodeArgs:['--input-type=module','-e','await import('+JSON.stringify(pathToFileURL(CLIENT).href)+');']});
    assert.equal(imported.code,0);assert.equal(imported.stdout,'');assert.equal(imported.stderr,'');assert.equal(f.connects.length,0);
    const result=await f.cli(wire('batch','claim_ready',{owner_id:owner}),{env:{NODE_USE_ENV_PROXY:'1',NODE_NO_WARNINGS:'1'}});
    assert.equal(result.code,0,result.stderr);assert.equal(JSON.parse(result.stdout).protocol,protocols.batch);
    assert.equal(f.connects.length,1);assert.equal(f.posts.length,1);
  } finally {await f.close();}
});
