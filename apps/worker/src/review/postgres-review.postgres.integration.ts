import {mkdtempSync,readFileSync,writeFileSync,chmodSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import postgres from 'postgres';
import {beforeAll,beforeEach,afterAll,expect,it,vi} from 'vitest';
import {generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {CURSOR_READ_TABLES} from '@tsukimi/db/d1';
import {createPostgresCursorReviewer,createPostgresScheduledReviewer} from './postgres-store';
import {createMcpOAuthVerifier} from './mcp-oauth';
import {createReviewerMcpHandler} from './mcp-reviewer-http';
import {prepareEventAuthFixture,verifyEventPostgresPersistence} from './mcp-event-postgres-store.postgres.integration';

// Fixture-only protocol observations: SQL text, parameters and credentials
// are never saved. DataRow value bytes exclude protocol and TLS framing.
const wireMetrics=vi.hoisted(()=>({statements:0,frames:0,fieldBytes:0,enabled:false}));
vi.mock('postgres',async importOriginal=>{
  const original=await importOriginal<{default:typeof postgres}>();
  const measured=(url:string,options:Record<string,any>={})=>{
    if(!String(options.connection?.application_name??'').startsWith('chatgpt-'))return original.default(url,options);
    const count=(value:string)=>{if(wireMetrics.enabled)wireMetrics.fieldBytes+=Buffer.byteLength(value);return value;};
    return original.default(url,{...options,debug:(_id:number,query:string)=>{if(wireMetrics.enabled){wireMetrics.frames++;wireMetrics.statements+=query.split(';').filter(v=>v.trim()).length;}},types:{
      text:{to:25,from:[19,25,2950],serialize:String,parse:count},
      number:{to:0,from:[21,23,26,700,701],serialize:String,parse:(v:string)=>Number(count(v))},
      json:{to:114,from:[114,3802],serialize:JSON.stringify,parse:(v:string)=>JSON.parse(count(v))},
      boolean:{to:16,from:[16],serialize:(v:boolean)=>v?'t':'f',parse:(v:string)=>count(v)==='t'},
    }});
  };
  return {...original,default:measured};
});

// Failure modes/expected outcomes were saved before this test in
// output/automation-cloud-review-pull/postgres-https-failure-plan.md.
// An owned TLS loopback cluster only; no inherited libpq/app environment.
// Auth regression plan (before fix): prior suites leave NOLOGIN reviewer roles.
// This suite must use real LOGIN/TLS in an owned cluster and preserve every
// borrowed parent role/password/privilege. One local PG17 or cached Docker17
// fixture only, finite startup/cleanup; no shared auth ALTER or remote fallback.
let directory='',admin:postgres.Sql,baseUrl='',ca='',parentUrl='',ownedCluster=false,ownedContainer='';
let parentProof:postgres.Sql|undefined;
let scheduled:ReturnType<typeof createPostgresScheduledReviewer>,batch:ReturnType<typeof createPostgresCursorReviewer>;
const environment=Object.fromEntries(['PATH','HOME','TMPDIR','LANG','LC_ALL','LC_CTYPE','TZ'].filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]!]));
let fixtureCommandDeadline=0;
const run=(cmd:string,args:string[])=>{const remaining=fixtureCommandDeadline-Date.now();if(remaining<1)throw new Error('Owned PostgreSQL fixture deadline');return execFileSync(cmd,args,{env:environment,stdio:'ignore',timeout:Math.min(5000,remaining)});};
const url=(role:string)=>{const parsed=new URL(baseUrl);parsed.username=role;parsed.password='synthetic-local-only';return parsed.href;};
const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const host=id(100),other=id(101),hostChannel=id(1),guest=id(2),person=id(3);
const load=(name:string)=>readFileSync(new URL('../../../../packages/db/migrations/'+name,import.meta.url),'utf8');
const sc=(operation:string,extra:Record<string,unknown>={},run_id=scheduledRun)=>scheduled.call({protocol:'tsukimi-scheduled-review/v1',operation,run_id,...extra});
let scheduledRun='';
beforeAll(async()=>{
  fixtureCommandDeadline=Date.now()+25000;
  const explicit=process.env.TSUKIMI_TEST_DATABASE_URL;
  if(explicit){
    let parsed:URL;try {parsed=new URL(explicit);}catch {throw new Error('Refused non-disposable PostgreSQL test fixture');}
    if(!['postgres:','postgresql:'].includes(parsed.protocol)||!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname)||parsed.username!=='postgres'||parsed.password!=='test-only'||parsed.pathname!=='/tsukimi_pr_test'||parsed.search||parsed.hash||!/^\d+$/.test(parsed.port)||Number(parsed.port)<1||Number(parsed.port)>65535||process.env.TSUKIMI_TEST_POSTGRES_TLS!=='true'||!process.env.TSUKIMI_TEST_POSTGRES_CA)throw new Error('Refused non-disposable PostgreSQL test fixture');
    ca=readFileSync(process.env.TSUKIMI_TEST_POSTGRES_CA,'utf8');if(!ca.includes('BEGIN CERTIFICATE')||ca.includes('PRIVATE KEY'))throw new Error('Invalid public test CA');
    parentProof=postgres(parsed.href,{max:1,prepare:false,max_pipeline:0,fetch_types:false,ssl:{rejectUnauthorized:true,ca}});
    await parentProof.unsafe("CREATE TEMP TABLE gateway_fixture_role_observation AS SELECT rolname,rolcanlogin,rolsuper,rolcreaterole,rolcreatedb,rolbypassrls,rolpassword FROM pg_authid WHERE rolname IN('cursor_batch_reviewer','grok_second_pass','anon','authenticated','service_role')");
    // The validated parent is observed only. Dedicated role names are global,
    // so a child database cannot isolate real LOGIN from older NOLOGIN suites.
    parentUrl=parsed.href;
  }
  directory=mkdtempSync(join(tmpdir(),'tsukimi-reviewer-tls-'));
  let hostBinaries=false;
  try {hostBinaries=/PostgreSQL\) 17\./.test(execFileSync('initdb',['--version'],{env:environment,encoding:'utf8',timeout:2000}))
    &&/PostgreSQL\) 17\./.test(execFileSync('pg_ctl',['--version'],{env:environment,encoding:'utf8',timeout:2000}));}catch {}
  const listener=net.createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));
  const port=(listener.address() as net.AddressInfo).port;await new Promise<void>(r=>listener.close(()=>r()));
  if(hostBinaries){
    ownedCluster=true;run('initdb',['-D',join(directory,'data'),'--username=postgres','--auth=trust','--no-locale','--encoding=UTF8']);
  }else {
    ownedContainer='tsukimi-gateway-'+randomUUID();
    run('docker',['run','--pull=never','--detach','--rm','--name',ownedContainer,'-e','POSTGRES_USER=postgres','-e','POSTGRES_PASSWORD=test-only','-e','POSTGRES_DB=postgres','-p',`127.0.0.1:${port}:5432`,'postgres:17']);
    let ready=false;for(let attempt=0;attempt<15;attempt++){try {execFileSync('docker',['exec',ownedContainer,'pg_isready','-h','127.0.0.1','-U','postgres','-d','postgres'],{env:environment,stdio:'ignore',timeout:1000});ready=true;break;}catch {await new Promise(r=>setTimeout(r,500));}}
    if(!ready)throw new Error('Owned cached PostgreSQL17 fixture did not become ready');
    mkdirSync(join(directory,'data'));
  }
  run('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(directory,'data/server.key'),'-out',join(directory,'data/server.crt'),'-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1,DNS:localhost']);
  chmodSync(join(directory,'data/server.key'),0o600);ca=readFileSync(join(directory,'data/server.crt'),'utf8');
  if(ownedCluster){
    writeFileSync(join(directory,'data/pg_hba.conf'),'local all all trust\nhostssl all cursor_batch_reviewer,grok_second_pass,authenticator 127.0.0.1/32 scram-sha-256\nhost all all 127.0.0.1/32 trust\n');
    run('pg_ctl',['-D',join(directory,'data'),'-l',join(directory,'postgres.log'),'-o',`-h 127.0.0.1 -p ${port} -k ${directory} -c ssl=on`,'-w','start']);
    baseUrl=`postgresql://postgres@127.0.0.1:${port}/postgres`;
  }else {
    run('docker',['cp',join(directory,'data/server.key'),ownedContainer+':/var/lib/postgresql/data/server.key']);run('docker',['cp',join(directory,'data/server.crt'),ownedContainer+':/var/lib/postgresql/data/server.crt']);
    run('docker',['exec','-u','root',ownedContainer,'chown','postgres:postgres','/var/lib/postgresql/data/server.key','/var/lib/postgresql/data/server.crt']);run('docker',['exec','-u','root',ownedContainer,'chmod','600','/var/lib/postgresql/data/server.key']);
    run('docker',['exec',ownedContainer,'psql','-U','postgres','-d','postgres','-v','ON_ERROR_STOP=1','-c',"ALTER SYSTEM SET ssl='on'"]);run('docker',['exec',ownedContainer,'psql','-U','postgres','-d','postgres','-v','ON_ERROR_STOP=1','-c','SELECT pg_reload_conf()']);
    baseUrl=`postgresql://postgres:test-only@127.0.0.1:${port}/postgres`;
  }
  admin=postgres(baseUrl,{max:1,prepare:false,max_pipeline:0,fetch_types:false,onnotice:()=>{},...(ownedContainer?{ssl:{rejectUnauthorized:true,ca}}:{})});
  await admin.unsafe("DO $$BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='cursor_batch_reviewer') THEN CREATE ROLE cursor_batch_reviewer LOGIN;END IF;IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='grok_second_pass') THEN CREATE ROLE grok_second_pass LOGIN;END IF;END$$;ALTER ROLE cursor_batch_reviewer PASSWORD 'synthetic-local-only';ALTER ROLE grok_second_pass PASSWORD 'synthetic-local-only';");
  await admin.unsafe("DO $$BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon;END IF;IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated;END IF;IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role;END IF;END$$;ALTER ROLE cursor_batch_reviewer BYPASSRLS;ALTER ROLE grok_second_pass BYPASSRLS;CREATE TYPE platform AS ENUM('youtube','twitch');CREATE TYPE review_status AS ENUM('pending','approved','rejected');CREATE TYPE stream_status AS ENUM('scheduled','live','ended');");
  for(const [name,table] of Object.entries(CURSOR_READ_TABLES)){
    const columns=Object.entries(table.columns).map(([column,type])=>{
      const value=column===table.key?' PRIMARY KEY'+(column==='id'?' DEFAULT gen_random_uuid()':''):column==='created_at'||column==='updated_at'||column==='added_at'?' DEFAULT now()':column==='aliases'?" DEFAULT '{}'":column==='is_active'?' DEFAULT true':column==='is_hidden'?' DEFAULT false':column==='review_status'?" DEFAULT 'approved'":column==='status'?" DEFAULT 'live'":'';
      return '"'+column+'" '+type+value;
    });
    await admin.unsafe('CREATE TABLE "'+name+'"('+columns.join(',')+')');
  }
  await admin.unsafe(`ALTER TABLE stream_collaborator ADD UNIQUE(stream_id,raw_name);ALTER TABLE external_stream ADD UNIQUE(platform,platform_video_id);ALTER TABLE stream_event ADD UNIQUE(slug);
    CREATE TABLE private_sentinel(secret text);INSERT INTO private_sentinel VALUES('synthetic-private');
    CREATE SCHEMA net;CREATE FUNCTION net.http_post(url text,body jsonb DEFAULT '{}',params jsonb DEFAULT '{}',headers jsonb DEFAULT '{}',timeout_milliseconds int DEFAULT 2000) RETURNS bigint LANGUAGE sql AS 'SELECT 0::bigint';`);
  for(const name of ['0063_review_event_safety.sql','0074_cursor_live_batches.sql','0078_cursor_batch_webhook_url.sql','0119_chatgpt_review_pull.sql','0120_chatgpt_review_gateway_budget.sql','0095_reverse_collaborator_evidence.sql','0096_cursor_reverse_evidence.sql'])await admin.unsafe(load(name));
  await prepareEventAuthFixture((statement,args)=>admin.unsafe(statement,args as never[]));
  for(const name of ['0121_chatgpt_mcp_auth.sql','0122_chatgpt_mcp_events.sql'])await admin.unsafe(load(name));
  await admin.unsafe(`GRANT SELECT ON channel,channel_platform_link,stream,stream_classification,stream_collaborator,stream_event,stream_event_stream,external_streamer,external_stream TO grok_second_pass;
    GRANT UPDATE(stream_type,game_canonical,resolved_topic_slug,raw_json) ON stream_classification TO grok_second_pass;
    GRANT INSERT(stream_id,raw_name,matched_channel_id,external_streamer_id,confidence,review_status,source),UPDATE(review_status,matched_channel_id,external_streamer_id) ON stream_collaborator TO grok_second_pass;
    GRANT INSERT,UPDATE ON external_streamer,external_stream TO grok_second_pass;GRANT INSERT,UPDATE,DELETE ON stream_event_stream TO grok_second_pass;GRANT INSERT(id,slug,title,event_tag,detection_method,starts_at,ends_at,created_at,updated_at) ON stream_event TO grok_second_pass;`);
  scheduled=createPostgresScheduledReviewer(url('grok_second_pass'),{mode:'write',ready:true,tlsCa:ca});
  batch=createPostgresCursorReviewer(url('cursor_batch_reviewer'),{mode:'write',ready:true,tlsCa:ca});
},30000);
beforeEach(async()=>{
  scheduledRun=randomUUID();
  await admin.unsafe('TRUNCATE review_cloud.runs;UPDATE review_cloud.daily SET requests=0,wire_bytes=0,run_starts=0');
  await admin.unsafe('TRUNCATE review_mcp_auth.bindings,auth.oauth_authorizations,auth.oauth_consents,auth.sessions,auth.oauth_clients,auth.users');
  await admin.unsafe('TRUNCATE cursor_review.batches,cursor_review.groups,channel_platform_link,stream_event_stream,stream_event,stream_collaborator,stream_classification,external_stream,external_streamer,stream,channel CASCADE');
  await admin.unsafe("UPDATE cursor_review.config SET mode='pull',dispatched=0,budget_day=(now() AT TIME ZONE 'UTC')::date;ALTER TABLE stream ENABLE TRIGGER cursor_review_live_insert;ALTER TABLE stream ENABLE TRIGGER cursor_review_live_update;");
  await admin`INSERT INTO channel(id,display_name,aliases) VALUES(${hostChannel},'Synthetic host',ARRAY['Synthetic host']),(${guest},'Synthetic guest','{}')`;
  await admin`INSERT INTO stream(id,channel_id,title,description,status,platform,scheduled_start_at,actual_start_at,platform_video_id) VALUES(${host},${hostChannel},'Synthetic host with guest','Context','live','youtube',now(),now(),'abcdefghijk'),(${other},${guest},'Future schedule','Future','scheduled','youtube',now()+interval '90 days',null,'zyxwvutsrqp')`;
  await admin`INSERT INTO external_streamer(id,raw_name,display_name,platform,platform_handle,platform_channel_id,aliases,first_seen_stream_id) VALUES(${person},'External','External','twitch','external','123',ARRAY['old alias'],${host})`;
  await admin`INSERT INTO stream_collaborator(stream_id,raw_name,external_streamer_id,review_status,confidence,source) VALUES(${host},'External',${person},'pending',0.5,'regex')`;
  await admin`INSERT INTO stream_classification(stream_id,stream_type,game_canonical,resolved_topic_slug,model,raw_json) VALUES(${host},'gaming','Old','old','worker',${admin.json({keep:'retained',manual_override:{by:'operator',reason:'prior evidence'}})}),(${other},'gaming','Established','established','worker','{}')`;
  await admin.unsafe("UPDATE cursor_review.groups SET ready_at=now()-interval '1 second'");
});
const observedHosts=async(ids=[host])=>{
  const page=await sc('read',{query:{table:'stream',columns:['id','host_revision'],where:[{column:'id',op:'in',values:ids}]}}) as {rows:{id:string;host_revision:string}[]};
  return page.rows.map(row=>({stream_id:row.id,host_revision:row.host_revision}));
};
const seedNativeSession=async(subject:string,client:string,sessionId:string,audience:string)=>{
  await admin.unsafe("INSERT INTO auth.users(id,role)VALUES($1,'authenticated');",[subject]);
  await admin.unsafe('INSERT INTO auth.oauth_clients(id)VALUES($1)',[client]);
  await admin.unsafe("INSERT INTO auth.oauth_consents(id,user_id,client_id,scopes)VALUES(gen_random_uuid(),$1,$2,'openid')",[subject,client]);
  await admin.unsafe("INSERT INTO auth.sessions(id,user_id,oauth_client_id,not_after,scopes)VALUES($1,$2,$3,clock_timestamp()+interval '1 day','openid')",[sessionId,subject,client]);
  await admin.unsafe("INSERT INTO review_mcp_auth.bindings(role_name,subject_id,client_id,audience,token_role,callback_uri,dedicated_principal_verified,enabled)VALUES('grok_second_pass',$1,$2,$3,'review_mcp_scheduled_auth','https://chatgpt.example/callback',true,true)",[subject,client,audience]);
  const seconds=Math.floor(Date.now()/1000);return {subject,clientId:client,sessionId,audience,issuedAt:seconds-1,expiresAt:seconds+3599};
};
// R10 finding1: durable decision guards are verified through the actual public
// RPC, using managed-shaped ordinary claims/native rows in an owned TLS LOGIN.
// Failure/limit plan precedes tests in review-round10-finding1/postgres-fixture.
const seedConsentDecisionFixture=async()=>{
  const subject=id(900),sessionId=id(901),batchClient=id(902),scheduledClient=id(903);
  const authorization='FixedSyntheticAuthorizationId001',nonce='a'.repeat(64);
  const clients=[{mode:'batch',id:batchClient,callback:'https://chatgpt.example.test/callback/batch',scopes:['openid']},
    {mode:'scheduled',id:scheduledClient,callback:'https://chatgpt.example.test/callback/scheduled',scopes:['openid']}];
  await admin.unsafe(`TRUNCATE review_mcp_auth.bindings,review_mcp_auth.setup_daily,auth.oauth_authorizations,auth.oauth_consents,auth.sessions,auth.oauth_clients,auth.users;
    DO $fixture$ BEGIN
      IF to_regclass('review_mcp_auth.consent_decisions') IS NOT NULL THEN TRUNCATE review_mcp_auth.consent_decisions;END IF;
      IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='authenticator') THEN CREATE ROLE authenticator LOGIN NOINHERIT PASSWORD 'synthetic-local-only';END IF;
    END $fixture$;GRANT authenticated TO authenticator;`);
  await admin.unsafe("INSERT INTO auth.users(id,role)VALUES($1,'authenticated')",[subject]);
  await admin.unsafe("INSERT INTO auth.sessions(id,user_id,oauth_client_id,not_after)VALUES($1,$2,NULL,clock_timestamp()+interval '1 day')",[sessionId,subject]);
  await admin.unsafe('INSERT INTO auth.oauth_clients(id)VALUES($1),($2)',[batchClient,scheduledClient]);
  await admin.unsafe(`INSERT INTO review_mcp_auth.bindings(role_name,subject_id,client_id,audience,token_role,callback_uri,dedicated_principal_verified,enabled)
    VALUES('cursor_batch_reviewer',$1,$2,'https://review.example.test/mcp/batch','review_mcp_batch_auth',$4,true,true),
      ('grok_second_pass',$1,$3,'https://review.example.test/mcp/scheduled','review_mcp_scheduled_auth',$5,true,true)`,[subject,batchClient,scheduledClient,clients[0]!.callback,clients[1]!.callback]);
  const seedAuthorization=async(identifier=authorization)=>admin.unsafe(`INSERT INTO auth.oauth_authorizations(id,authorization_id,client_id,user_id,redirect_uri,scope,resource,expires_at)
    VALUES(gen_random_uuid(),$1,$2,$3,$4,'openid','https://review.example.test/mcp/batch',clock_timestamp()+interval '3 minutes')`,[identifier,batchClient,subject,clients[0]!.callback]);
  await seedAuthorization();
  const claims={sub:subject,session_id:sessionId,role:'authenticated',aud:'authenticated',is_anonymous:false};
  const open=()=>postgres(url('authenticator'),{max:1,prepare:false,max_pipeline:0,fetch_types:false,connect_timeout:2,idle_timeout:1,ssl:{rejectUnauthorized:true,ca}});
  const call=async(client:postgres.Sql,operation:'bound'|'reserve',options:{authorization?:string;nonce?:string;claims?:Record<string,unknown>;clients?:unknown}={})=>client.begin(async q=>{
    await q.unsafe("SET LOCAL transaction_timeout='5s';SET LOCAL statement_timeout='3s';SET LOCAL lock_timeout='1s';SET LOCAL ROLE authenticated");
    await q`SELECT set_config('request.jwt.claims',${JSON.stringify(options.claims??claims)},true)`;
    const [caller]=await q.unsafe("SELECT current_user actor,session_user login,current_setting('role',true) selected_role,current_setting('request.jwt.claims',true)::jsonb claims");
    expect(caller).toMatchObject({actor:'authenticated',login:'authenticator',selected_role:'authenticated',claims:options.claims??claims});
    const parameters=[options.authorization??authorization,JSON.stringify(options.clients??clients)];
    // Text first preserves the exact JSON tuple instead of letting the driver
    // serialize an already-stringified jsonb parameter into a JSON string.
    const rows=operation==='bound'?await q.unsafe('SELECT public.review_mcp_consent_bound($1::text,$2::text::jsonb) allowed',parameters)
      :await q.unsafe('SELECT public.review_mcp_consent_reserve_decision($1::text,$2::text::jsonb,$3::text) allowed',[...parameters,options.nonce??nonce]);
    expect(typeof rows[0]!.allowed).toBe('boolean');return rows[0]!.allowed as boolean;
  });
  const proof=async(client:postgres.Sql)=>{
    const [value]=await client.unsafe('SELECT current_user AS role,session_user AS login,ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()');
    expect(value).toMatchObject({role:'authenticator',login:'authenticator',ssl:true});
  };
  return {subject,sessionId,batchClient,scheduledClient,authorization,nonce,clients,claims,open,call,proof,seedAuthorization};
};
it('durable consent decision has one concurrent winner across exact and mixed nonce generations',async()=>{
  for(const mixed of [false,true]){
    const fixture=await seedConsentDecisionFixture(),first=fixture.open(),second=fixture.open();
    try{
      await Promise.all([fixture.proof(first),fixture.proof(second)]);
      expect(await fixture.call(first,'bound')).toBe(true);
      const nonces=[fixture.nonce,mixed?'b'.repeat(64):fixture.nonce];
      const results=await Promise.all([fixture.call(first,'reserve',{nonce:nonces[0]}),fixture.call(second,'reserve',{nonce:nonces[1]})]);
      expect(results.filter(Boolean)).toHaveLength(1);
      const rows=await admin.unsafe('SELECT authorization_id,subject_id,session_id,nonce_sha256 FROM review_mcp_auth.consent_decisions');
      expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({authorization_id:fixture.authorization,subject_id:fixture.subject,session_id:fixture.sessionId});
      expect(nonces).toContain(rows[0]!.nonce_sha256);
      expect(await fixture.call(first,'bound')).toBe(false);
      expect((await admin.unsafe('SELECT status::text status FROM auth.oauth_authorizations'))[0]).toMatchObject({status:'pending'});
      expect((await admin.unsafe('SELECT count(*)::int count FROM auth.oauth_consents'))[0]!.count).toBe(0);
    }finally{await Promise.allSettled([first.end({timeout:2}),second.end({timeout:2})]);}
  }
},15000);
it('durable consent decision rejects a fresh-pool replay after an ignored committed result and migration reapply',async()=>{
  const fixture=await seedConsentDecisionFixture(),first=fixture.open();
  try{await fixture.proof(first);await fixture.call(first,'reserve');/* Completed result deliberately ignored; no actual wire fault claimed. */
    expect((await admin.unsafe('SELECT count(*)::int count FROM review_mcp_auth.consent_decisions'))[0]!.count).toBe(1);}
  finally{await first.end({timeout:2});}
  const later=fixture.open();
  try{
    await fixture.proof(later);expect(await fixture.call(later,'reserve')).toBe(false);
    expect(await fixture.call(later,'reserve',{nonce:'b'.repeat(64)})).toBe(false);
    expect(await fixture.call(later,'bound')).toBe(false);
    const before=await admin.unsafe('SELECT to_jsonb(d) value FROM review_mcp_auth.consent_decisions d');
    await admin.unsafe(load('0121_chatgpt_mcp_auth.sql'));
    expect(await admin.unsafe('SELECT to_jsonb(d) value FROM review_mcp_auth.consent_decisions d')).toEqual(before);
    expect(await fixture.call(later,'bound')).toBe(false);expect(await fixture.call(later,'reserve')).toBe(false);
  }finally{await later.end({timeout:2});}
},15000);
it('durable consent decision rejects wrong ordinary authority/native pending state and keeps private ACL',async()=>{
  const fixture=await seedConsentDecisionFixture(),client=fixture.open();
  try{
    await fixture.proof(client);
    for(const claims of [{...fixture.claims,sub:id(904)},{...fixture.claims,session_id:id(905)},
      {...fixture.claims,client_id:fixture.batchClient},{...fixture.claims,role:'review_mcp_batch_auth',aud:'https://review.example.test/mcp/batch'},
      {...fixture.claims,is_anonymous:true}])expect(await fixture.call(client,'reserve',{claims})).toBe(false);
    for(const nonce of ['a'.repeat(63),'A'.repeat(64),'z'.repeat(64)])expect(await fixture.call(client,'reserve',{nonce})).toBe(false);
    expect(await fixture.call(client,'reserve',{clients:[{...fixture.clients[0],callback:'https://unrelated.example.test/callback'},fixture.clients[1]]})).toBe(false);
    for(const change of ["status='approved'","expires_at=clock_timestamp()","user_id='00000000-0000-4000-8000-000000000904'","scope='openid email'","redirect_uri='https://unrelated.example.test/callback'"]){
      await admin.unsafe('UPDATE auth.oauth_authorizations SET '+change);expect(await fixture.call(client,'reserve')).toBe(false);
      await admin.unsafe('TRUNCATE auth.oauth_authorizations');await fixture.seedAuthorization();
    }
    await admin.unsafe('UPDATE auth.sessions SET oauth_client_id=$1 WHERE id=$2',[fixture.batchClient,fixture.sessionId]);
    expect(await fixture.call(client,'reserve')).toBe(false);
    expect((await admin.unsafe('SELECT count(*)::int count FROM review_mcp_auth.consent_decisions'))[0]!.count).toBe(0);
    const signature='public.review_mcp_consent_reserve_decision(text,jsonb,text)';
    for(const role of ['anon','service_role','cursor_batch_reviewer','grok_second_pass','review_mcp_batch_auth','review_mcp_scheduled_auth','authenticator','public'])
      expect((await admin.unsafe("SELECT has_function_privilege($1,$2::regprocedure,'EXECUTE') allowed",[role,signature]))[0]!.allowed).toBe(false);
    expect((await admin.unsafe("SELECT has_function_privilege('authenticated',$1::regprocedure,'EXECUTE') allowed",[signature]))[0]!.allowed).toBe(true);
    await expect(client.unsafe('SELECT public.review_mcp_consent_reserve_decision($1,$2::text::jsonb,$3)',[fixture.authorization,JSON.stringify(fixture.clients),fixture.nonce])).rejects.toThrow();
    await expect(client.begin(async q=>{await q.unsafe('SET LOCAL ROLE authenticated');await q.unsafe('SELECT * FROM review_mcp_auth.consent_decisions');})).rejects.toThrow();
    for(const role of ['anon','authenticated','service_role','cursor_batch_reviewer','grok_second_pass'])
      expect((await admin.unsafe("SELECT has_table_privilege($1,'review_mcp_auth.consent_decisions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') allowed",[role]))[0]!.allowed).toBe(false);
  }finally{await client.end({timeout:2});}
},15000);
it('durable consent decision respects eight setup attempts and sixty-four retained lifetime records',async()=>{
  let fixture=await seedConsentDecisionFixture(),client=fixture.open();
  try{
    await fixture.proof(client);
    for(let attempt=0;attempt<8;attempt++)expect(await fixture.call(client,'reserve',{authorization:'OtherSyntheticAuthorizationId001'})).toBe(false);
    expect((await admin.unsafe('SELECT attempts FROM review_mcp_auth.setup_daily'))[0]!.attempts).toBe(8);
    expect(await fixture.call(client,'reserve')).toBe(false);expect(await fixture.call(client,'bound')).toBe(false);
    expect((await admin.unsafe('SELECT attempts FROM review_mcp_auth.setup_daily'))[0]!.attempts).toBe(8);
    expect((await admin.unsafe('SELECT count(*)::int count FROM review_mcp_auth.consent_decisions'))[0]!.count).toBe(0);
  }finally{await client.end({timeout:2});}
  fixture=await seedConsentDecisionFixture();client=fixture.open();
  try{
    // Seed only this disposable fixture's old immutable decisions; production
    // has no exposed reset/cleanup or test clock. No corresponding Auth grant.
    await admin.unsafe(`INSERT INTO review_mcp_auth.consent_decisions(authorization_id,subject_id,session_id,nonce_sha256)
      SELECT 'SyntheticDecision'||lpad(n::text,15,'0'),$1,$2,repeat('c',64) FROM generate_series(1,63)n`,[fixture.subject,fixture.sessionId]);
    expect(await fixture.call(client,'reserve')).toBe(true);
    expect((await admin.unsafe('SELECT count(*)::int count FROM review_mcp_auth.consent_decisions'))[0]!.count).toBe(64);
    const next='LaterSyntheticAuthorizationId001';await fixture.seedAuthorization(next);
    expect(await fixture.call(client,'reserve',{authorization:next})).toBe(false);expect(await fixture.call(client,'bound',{authorization:next})).toBe(false);
    const before=await admin.unsafe('SELECT to_jsonb(d) value FROM review_mcp_auth.consent_decisions d ORDER BY authorization_id');
    await admin.unsafe(load('0121_chatgpt_mcp_auth.sql'));
    expect(await admin.unsafe('SELECT to_jsonb(d) value FROM review_mcp_auth.consent_decisions d ORDER BY authorization_id')).toEqual(before);
    expect(await fixture.call(client,'reserve',{authorization:next})).toBe(false);
    expect((await admin.unsafe('SELECT count(*)::int count FROM auth.oauth_consents'))[0]!.count).toBe(0);
  }finally{await client.end({timeout:2});}
},15000);
it('proves native Auth helper owner and private ACL against managed-shaped RLS while retaining the SUPER fixture limitation',async()=>{
  const tables=await admin.unsafe(`SELECT c.relname,pg_get_userbyid(c.relowner) owner,c.relrowsecurity rls,c.relforcerowsecurity force_rls,
    (SELECT count(*)::integer FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid) policies
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='auth' AND c.relname IN('oauth_authorizations','oauth_clients','oauth_consents','sessions','users') ORDER BY c.relname`);
  expect(tables).toHaveLength(5);
  for(const table of tables)expect(table).toMatchObject({owner:'supabase_auth_admin',rls:['users','sessions'].includes(table.relname),force_rls:false,policies:0});
  expect((await admin.unsafe("SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=session_user"))[0]).toMatchObject({rolsuper:true});
  for(const signature of ['review_mcp_auth.native_authorization_state(uuid,uuid,uuid)','review_mcp_auth.native_consent_binding(text,uuid,uuid,jsonb)']){
    const [helper]=await admin.unsafe(`SELECT pg_get_userbyid(p.proowner) owner,p.prosecdef definer,to_jsonb(p.proconfig) config,
      NOT EXISTS(SELECT FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) acl
        WHERE acl.privilege_type<>'EXECUTE' OR acl.is_grantable OR acl.grantee NOT IN(
          (SELECT oid FROM pg_catalog.pg_roles WHERE rolname='postgres'),
          (SELECT oid FROM pg_catalog.pg_roles WHERE rolname='review_mcp_auth_owner'))) exact_acl,
      has_function_privilege('review_mcp_auth_owner',p.oid,'EXECUTE') private_execute
      FROM pg_catalog.pg_proc p WHERE p.oid=$1::regprocedure`,[signature]);
    expect(helper).toMatchObject({owner:'postgres',definer:true,exact_acl:true,private_execute:true});
    expect(helper!.config).toEqual(expect.arrayContaining(['search_path=pg_catalog, pg_temp','lock_timeout=1s','statement_timeout=3s','row_security=on']));
    for(const role of ['cursor_batch_reviewer','grok_second_pass','review_mcp_events_owner','anon','authenticated','service_role','public'])
      expect((await admin.unsafe("SELECT has_function_privilege($1,$2::regprocedure,'EXECUTE') allowed",[role,signature]))[0]).toMatchObject({allowed:false});
  }
  const [privateOwner]=await admin.unsafe(`SELECT r.rolcanlogin,r.rolbypassrls,
    has_schema_privilege(r.oid,'auth','USAGE') auth_usage,
    EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='auth' AND c.relname IN('oauth_authorizations','oauth_clients','oauth_consents','sessions','users')
      AND(has_any_column_privilege(r.oid,c.oid,'SELECT') OR has_any_column_privilege(r.oid,c.oid,'UPDATE'))) auth_columns
    FROM pg_catalog.pg_roles r WHERE r.rolname='review_mcp_auth_owner'`);
  expect(privateOwner).toMatchObject({rolcanlogin:false,rolbypassrls:false,auth_usage:false,auth_columns:false});
  await expect(scheduled.controlTransaction(q=>q('SELECT review_mcp_auth.native_authorization_state($1::uuid,$2::uuid,$3::uuid)',[id(790),id(791),id(792)]))).rejects.toThrow();
  await expect(scheduled.controlTransaction(q=>q('ALTER FUNCTION review_mcp_auth.native_authorization_state(uuid,uuid,uuid) RESET ALL'))).rejects.toThrow();
  await expect(scheduled.controlTransaction(q=>q('SELECT id FROM auth.users LIMIT 1'))).rejects.toThrow();
});
it('enforces durable native MCP event authorization, encrypted subscriptions, quota and outbox guards in owned TLS PostgreSQL',async()=>{
  const receipt=await verifyEventPostgresPersistence({admin:(statement,args)=>admin.unsafe(statement,args as never[]),scheduled,batch,reapply:async()=>{
    try{for(const name of ['0121_chatgpt_mcp_auth.sql','0122_chatgpt_mcp_events.sql'])await admin.unsafe(load(name));}
    catch(error){await admin.unsafe('ROLLBACK');throw error;}
  }});
  expect(receipt.assertions).toBeGreaterThan(30);
},10000);
it('enforces native product session revocation and commit locks without losing consumed admission or changing legacy HTTP',async()=>{
  const session=await seedNativeSession(id(710),id(711),id(712),'https://reviewer.example/internal/mcp/scheduled');
  const request={protocol:'tsukimi-scheduled-review/v1' as const,operation:'capabilities'},serialize=(value:unknown)=>JSON.stringify(value);
  const response=JSON.parse(await scheduled.callWireAuthorized(request,serialize,session));expect(response.result.role).toBe('grok_second_pass');
  let revoke:Promise<unknown>|undefined,revoked=false;
  await scheduled.controlTransaction(async q=>{
    const proof=await q('SELECT review_mcp_auth.assert_authorized($1::uuid,$2::uuid,$3::text,$4::uuid) AS revision',[session.subject,session.clientId,session.audience,session.sessionId]);
    expect(proof[0]?.revision).toMatch(/^[0-9a-f]{32}$/);
    revoke=admin.unsafe('UPDATE auth.oauth_consents SET revoked_at=clock_timestamp() WHERE user_id=$1 AND client_id=$2',[session.subject,session.clientId]).then(()=>{revoked=true;});
    await new Promise(resolve=>setTimeout(resolve,40));expect(revoked).toBe(false);
  });
  await revoke;expect(revoked).toBe(true);
  const before=(await admin.unsafe("SELECT requests,wire_bytes,run_starts FROM review_cloud.daily WHERE role_name='grok_second_pass'"))[0]!;
  await expect(scheduled.callWireAuthorized({protocol:request.protocol,operation:'scope',run_id:scheduledRun},serialize,session)).rejects.toThrow('review_outcome_unknown');
  const denied=(await admin.unsafe("SELECT requests,wire_bytes,run_starts FROM review_cloud.daily WHERE role_name='grok_second_pass'"))[0]!;
  expect(Number(denied.requests)-Number(before.requests)).toBe(1);expect(denied.wire_bytes).toBe(before.wire_bytes);
  // Original admission deliberately commits the attempted scope/run budget,
  // even when later authorization fails. It acquires no product-row scope.
  expect(Number(denied.run_starts)-Number(before.run_starts)).toBe(1);
  expect((await admin.unsafe('SELECT count(*)::integer count FROM review_cloud.runs'))[0]!.count).toBe(1);
  await admin.unsafe('UPDATE auth.oauth_consents SET revoked_at=NULL WHERE user_id=$1 AND client_id=$2',[session.subject,session.clientId]);
  await admin.unsafe('DELETE FROM auth.sessions WHERE id=$1',[session.sessionId]);
  await expect(scheduled.callWireAuthorized(request,serialize,session)).rejects.toThrow('review_outcome_unknown');
  for(const proof of [{...session,subject:id(713)},{...session,clientId:id(713)},{...session,audience:session.audience+'/wrong'},{...session,expiresAt:Math.floor(Date.now()/1000)-1}]){
    await expect(scheduled.callWireAuthorized(request,serialize,proof)).rejects.toThrow('review_outcome_unknown');
  }
  await expect(scheduled.controlTransaction(q=>q('SELECT id FROM auth.sessions'))).rejects.toThrow('review_outcome_unknown');
  expect(await scheduled.call({protocol:request.protocol,operation:'capabilities'})).toMatchObject({role:'grok_second_pass',ready:true});
});
// Plan predates this composed E2E scenario:
// output/mcp-events-feasibility-20261005/composed-mcp-postgres-plan.md.
it('composes real MCP HTTP and ES256 OAuth with owned TLS PostgreSQL, exact wire charging and shared-store drain',async()=>{
  const version='2026-07-28',resource='https://reviewer.example/internal/mcp/scheduled';
  const issuer='https://owned-fixture.supabase.co/auth/v1',owner=id(700),client=id(701);
  await seedNativeSession(owner,client,id(702),resource);
  const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const signingKey={...keys.publicKey.export({format:'jwk'}),kid:'owned-fixture-key',alg:'ES256',use:'sig'};
  let jwksReads=0,httpRequests=0,successes=0,totalWireBytes=0,runWireBytes=0,rpcId=0;
  // Owned bytes injected into the real verifier; this does not prove live
  // issuer issuance or network/TLS retrieval of its public JWKS.
  const verifier=createMcpOAuthVerifier({issuer,jwksUrl:issuer+'/.well-known/jwks.json',resource,
    clientId:client,ownerSub:owner,requiredScopes:[],expectedTokenRole:'review_mcp_scheduled_auth'},{fetch:async()=>{
    jwksReads++;return new Response(JSON.stringify({keys:[signingKey]}),{headers:{'content-type':'application/json'}});
  }});
  const bearer=(patch:Record<string,unknown>={})=>{
    const seconds=Math.floor(Date.now()/1000),encode=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
    const input=encode({alg:'ES256',kid:signingKey.kid,typ:'at+jwt'})+'.'+encode({iss:issuer,aud:resource,sub:owner,client_id:client,
      iat:seconds,exp:seconds+3600,role:'review_mcp_scheduled_auth',aal:'aal1',session_id:id(702),email:'',phone:'',is_anonymous:false,...patch});
    return 'Bearer '+input+'.'+sign('sha256',Buffer.from(input),{key:keys.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');
  };
  const handler=createReviewerMcpHandler({role:'scheduled',resource,verifier,store:scheduled});
  const server=http.createServer((req,res)=>{void handler.handle(req,res);});
  const ledger=async()=>{
    const daily=(await admin`SELECT requests,wire_bytes FROM review_cloud.daily WHERE role_name='grok_second_pass'`)[0];
    const run=(await admin`SELECT requests,wire_bytes FROM review_cloud.runs WHERE run_id=${scheduledRun}`)[0];
    return {dailyRequests:Number(daily?.requests??0),dailyBytes:Number(daily?.wire_bytes??0),
      runRequests:Number(run?.requests??0),runBytes:Number(run?.wire_bytes??0)};
  };
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const endpoint='http://127.0.0.1:'+(server.address() as net.AddressInfo).port+'/internal/mcp/scheduled';
  const invoke=async(name:string,args:Record<string,unknown>={},token=bearer(),headers:Record<string,string>={})=>{
    httpRequests++;
    const body={jsonrpc:'2.0',id:++rpcId,method:'tools/call',params:{name,arguments:args,_meta:{
      'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}}}};
    const response=await fetch(endpoint,{method:'POST',headers:{authorization:token,'content-type':'application/json',
      accept:'application/json, text/event-stream','MCP-Protocol-Version':version,'Mcp-Method':'tools/call','Mcp-Name':name,...headers},
      body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
    const wire=await response.text();return {status:response.status,wire,body:JSON.parse(wire)};
  };
  const successful=async(name:string,args:Record<string,unknown>={})=>{
    const before=await ledger(),response=await invoke(name,args),after=await ledger(),bytes=Buffer.byteLength(response.wire);
    expect(response.status).toBe(200);expect(response.body.result).toMatchObject({resultType:'complete',
      structuredContent:{protocol:'tsukimi-scheduled-review/v1'},_meta:{'io.modelcontextprotocol/serverInfo':{name:'tsukimi-reviewer-scheduled'}}});
    expect(response.body.result.isError).toBeUndefined();expect(after.dailyRequests-before.dailyRequests).toBe(1);
    expect(after.dailyBytes-before.dailyBytes).toBe(bytes);
    if(name!=='review_capabilities'){
      expect(after.runRequests-before.runRequests).toBe(1);expect(after.runBytes-before.runBytes).toBe(bytes);runWireBytes+=bytes;
    }
    successes++;totalWireBytes+=bytes;return response;
  };
  wireMetrics.statements=0;wireMetrics.frames=0;wireMetrics.fieldBytes=0;wireMetrics.enabled=true;
  try {
    const capability=await successful('review_capabilities');
    expect(capability.body.result.structuredContent.result).toMatchObject({role:'grok_second_pass',storage:'postgres',mode:'write',ready:true});
    const scoped=await successful('review_scope',{run_id:scheduledRun}),scope=scoped.body.result.structuredContent.result;
    expect(scope.stream_ids).toEqual([host,other]);expect(Date.parse(scope.run_expires_at)).toBeGreaterThan(Date.parse(scope.observed_at));
    const page=await successful('review_read',{run_id:scheduledRun,query:{table:'stream',columns:['id','title','host_revision'],
      where:[{column:'id',op:'eq',value:host}]}});
    const observed=page.body.result.structuredContent.result.rows[0];expect(observed.id).toBe(host);expect(observed.host_revision).toMatch(/^[0-9a-f]{32}$/);
    const name='検証済み 猫 🌓';
    const corrected=await successful('review_mutate',{run_id:scheduledRun,hosts:[{stream_id:host,host_revision:observed.host_revision}],
      mutations:[{table:'external_streamer',operation:'update',key:{id:person},values:{display_name:name},expected:{display_name:'External'}}]});
    expect(corrected.body.result.structuredContent.result).toMatchObject({status:'applied',changed:1});
    const after=await successful('review_read',{run_id:scheduledRun,query:{table:'external_streamer',columns:['id','display_name'],
      where:[{column:'id',op:'eq',value:person}]}});
    expect(after.body.result.structuredContent.result.rows).toEqual([{id:person,display_name:name}]);
    expect(Buffer.byteLength(after.wire)).toBeGreaterThan(after.wire.length);
    expect((await admin`SELECT display_name FROM external_streamer WHERE id=${person}`)[0]!.display_name).toBe(name);
    const negatives:{token:string;headers:Record<string,string>;status:number}[]=[
      {token:bearer({aud:resource+'/wrong'}),headers:{},status:401},
      {token:bearer({sub:id(703)}),headers:{},status:401},
      {token:bearer(),headers:{'MCP-Protocol-Version':'2025-11-25'},status:400},
    ];
    for(const negative of negatives){
      const before=await ledger(),statements=wireMetrics.statements;
      const denied=await invoke('review_scope',{run_id:scheduledRun},negative.token,negative.headers);
      expect(denied.status).toBe(negative.status);expect(await ledger()).toEqual(before);expect(wireMetrics.statements).toBe(statements);
    }
    expect(jwksReads).toBe(1);
    let pending:Promise<Awaited<ReturnType<typeof invoke>>>|undefined,draining:Promise<void>|undefined,drained=false;
    const prior=await ledger();
    await admin.begin(async tx=>{
      await tx`SELECT role_name FROM review_cloud.daily WHERE role_name='grok_second_pass' FOR UPDATE`;
      pending=invoke('review_capabilities');
      let blocked=false;
      for(let attempt=0;attempt<50;attempt++){
        const waiting=await tx`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND usename='grok_second_pass' AND wait_event_type='Lock') blocked`;
        if(waiting[0]!.blocked===true){blocked=true;break;}
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      expect(blocked).toBe(true);draining=handler.close();void draining.then(()=>{drained=true;});
      await new Promise(resolve=>setImmediate(resolve));expect(drained).toBe(false);
    });
    const drainedResponse=await pending!,charged=await ledger();await draining!;
    expect(drained).toBe(true);expect(drainedResponse.status).toBe(200);expect(drainedResponse.body.result.isError).toBeUndefined();
    const drainedBytes=Buffer.byteLength(drainedResponse.wire);expect(charged.dailyRequests-prior.dailyRequests).toBe(1);
    expect(charged.dailyBytes-prior.dailyBytes).toBe(drainedBytes);successes++;totalWireBytes+=drainedBytes;
    expect(charged).toEqual({dailyRequests:6,dailyBytes:totalWireBytes,runRequests:4,runBytes:runWireBytes});
    const closed=await invoke('review_capabilities');expect(closed.status).toBe(503);expect(await ledger()).toEqual(charged);
    expect(httpRequests).toBe(10);expect(successes).toBe(6);
    const statementCount=wireMetrics.statements,pgFieldBytes=wireMetrics.fieldBytes;wireMetrics.enabled=false;
    expect(await scheduled.call({protocol:'tsukimi-scheduled-review/v1',operation:'capabilities'})).toMatchObject({role:'grok_second_pass',ready:true});
    expect(await batch.call({protocol:'tsukimi-cursor-review/v1',operation:'capabilities'})).toMatchObject({role:'cursor_batch_reviewer',ready:true});
    console.info('MCP_POSTGRES_E2E '+JSON.stringify({http_requests:httpRequests,successful_calls:successes,jwks_injected_reads:jwksReads,
      http_wire_bytes:totalWireBytes,scheduled_run_wire_bytes:runWireBytes,restricted_sql_statements:statementCount,restricted_datarow_field_bytes:pgFieldBytes,
      shared_stores_usable_after_handler_close:true,live_issuer_verified:false,production_calls:0}));
  }finally {
    wireMetrics.enabled=false;await handler.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});
it('applies an effective wrong external-link removal with mandatory CAS and preserves original provenance',async()=>{
  await sc('scope');const hosts=await observedHosts();
  const command={table:'stream_collaborator',operation:'update',key:{stream_id:host,raw_name:'External'},values:{external_streamer_id:null},expected:{external_streamer_id:person}};
  expect(await sc('mutate',{hosts,mutations:[command]})).toMatchObject({status:'applied',changed:1});
  const after=await sc('read',{query:{table:'stream_collaborator',columns:['external_streamer_id','source','confidence'],where:[{column:'stream_id',op:'eq',value:host}]}});
  expect(after).toMatchObject({rows:[{external_streamer_id:null,source:'regex',confidence:'0.5'}]});
  await expect(sc('mutate',{hosts,mutations:[{...command,values:{review_status:'rejected'},expected:{}}]})).rejects.toThrow();
  await expect(sc('mutate',{hosts,mutations:[command]})).rejects.toThrow();
});
it('classifies with observed revisions and signed append-only audit, preserving unrelated numeric JSON',async()=>{
  await admin.unsafe(`UPDATE stream_classification SET raw_json=raw_json||'{"large_integer":9007199254740993}'::jsonb WHERE stream_id='${host}'`);
  await sc('scope');const hosts=await observedHosts();
  const page=await sc('read',{query:{table:'stream_classification',columns:['row_revision'],where:[{column:'stream_id',op:'eq',value:host}]}}) as {rows:{row_revision:string}[]};
  const change={stream_id:host,host_revision:hosts[0]!.host_revision,expected_revision:page.rows[0]!.row_revision,reason:'Verified current game',value:{stream_type:'gaming',game_canonical:'Established',resolved_topic_slug:'established'}};
  expect(await sc('classification',change)).toEqual({status:'applied',changed:1});
  const after=await sc('read',{query:{table:'stream_classification',columns:['game_canonical','model','raw_json'],where:[{column:'stream_id',op:'eq',value:host}]}}) as {rows:{game_canonical:string;model:string;raw_json:string}[]};
  expect(after.rows[0]).toMatchObject({game_canonical:'Established',model:'worker'});
  expect(after.rows[0]!.raw_json).toContain('9007199254740993');
  const audit=JSON.parse(after.rows[0]!.raw_json);expect(audit.keep).toBe('retained');expect(audit.manual_override).toMatchObject({by:'grok-second-pass',reason:'Verified current game',previous:{game_canonical:'Old',resolved_topic_slug:'old'}});expect(audit.manual_override_history).toHaveLength(2);
  expect(await sc('classification',change)).toEqual({status:'stale',changed:0});
});
it('roundtrips aliases losslessly, repairs the secondary platform and creates verified contextual YouTube metadata',async()=>{
  await sc('scope');const hosts=await observedHosts();
  const page=await sc('lookup_identities',{query:{table:'external_streamer',columns:['id','aliases','secondary_platform','secondary_channel_id'],fields:['aliases'],terms:['old alias'],match:'exact'}}) as {rows:{id:string;aliases:string;secondary_platform:null;secondary_channel_id:null}[]};
  expect(page.rows[0]!.aliases).toBe('["old alias"]');
  expect(await sc('mutate',{hosts,mutations:[{table:'external_streamer',operation:'update',key:{id:person},values:{aliases:JSON.stringify(['old alias','quote " slash \\ 日本語']),secondary_platform:'youtube',secondary_channel_id:'UCabcdefghijklmnopqrstuv'},expected:{aliases:page.rows[0]!.aliases,secondary_platform:null,secondary_channel_id:null}}]})).toMatchObject({changed:1});
  const metadata={external_streamer_id:person,platform:'youtube',platform_video_id:'abcdefghijz',title:'Verified live POV',status:'live',actual_start_at:new Date().toISOString(),detected_via_stream_id:host,expires_at:new Date(Date.now()+3600000).toISOString(),last_polled_at:new Date().toISOString()};
  expect(await sc('mutate',{hosts,mutations:[{table:'external_stream',operation:'insert',values:metadata}]})).toMatchObject({status:'applied',changed:1});
  const after=await sc('read',{query:{table:'external_streamer',columns:['aliases','platform','secondary_platform','secondary_channel_id'],where:[{column:'id',op:'eq',value:person}]}}) as {rows:{aliases:string;platform:string;secondary_platform:string}[]};
  expect(JSON.parse(after.rows[0]!.aliases)).toEqual(['old alias','quote " slash \\ 日本語']);expect(after.rows[0]).toMatchObject({platform:'twitch',secondary_platform:'youtube'});
});
it('creates a team event atomically, then moves/detaches using full microsecond membership expectations',async()=>{
  await sc('scope');const hosts=await observedHosts([host,other]),event=id(200);
  expect(await sc('create_event',{hosts,event:{id:event,slug:'synthetic-team',title:'Synthetic team',event_tag:'#syntheticT1',detection_method:'collab_overlap'},members:[{stream_id:host,expected_event_id:null,expected_added_reason:null,expected_added_at:null},{stream_id:other,expected_event_id:null,expected_added_reason:null,expected_added_at:null}]})).toMatchObject({status:'applied',changed:2,event_id:event});
  await admin`UPDATE stream_event_stream SET added_at='2026-10-04T01:02:03.123456Z'::timestamptz WHERE stream_id=${host}`;
  const membership=await sc('read',{query:{table:'stream_event_stream',columns:['event_id','added_reason','added_at'],where:[{column:'stream_id',op:'eq',value:host}]}}) as {rows:Record<string,unknown>[]};
  expect(membership.rows[0]!.added_at).toBe('2026-10-04T01:02:03.123456Z');
  await expect(sc('mutate',{hosts,mutations:[{table:'stream_event_stream',operation:'delete',key:{stream_id:host},expected:{...membership.rows[0],added_at:'2026-10-04T01:02:03.123000Z'}}]})).rejects.toThrow();
  expect(await sc('mutate',{hosts,mutations:[{table:'stream_event_stream',operation:'delete',key:{stream_id:host},expected:membership.rows[0]}]})).toMatchObject({changed:1});
});
afterAll(async()=>{
  fixtureCommandDeadline=Date.now()+15000;
  const closes=await Promise.allSettled([scheduled?.close(),batch?.close(),admin?.end({timeout:1}),parentProof?.end({timeout:1})]);
  try {if(ownedContainer)run('docker',['rm','-f',ownedContainer]);else if(ownedCluster&&directory)run('pg_ctl',['-D',join(directory,'data'),'-m','immediate','-w','stop']);}finally {if(directory)rmSync(directory,{recursive:true,force:true});}
  if(closes.some(result=>result.status==='rejected'))throw new Error('Fixture client close failed after owned cleanup');
});
it('atomically picks up authoritative batch scope once and returns complete future-inclusive scheduled scope',async()=>{
  const owner=randomUUID();
  const pickup=await batch.call({protocol:'tsukimi-cursor-review/v1',operation:'claim_ready',owner_id:owner}) as Record<string,unknown>;
  expect(pickup).toMatchObject({status:'claimed',stream_ids:[host]});
  const scope=await batch.call({protocol:'tsukimi-cursor-review/v1',operation:'scope',batch_id:pickup.batch_id,owner_id:owner});
  expect(scope).toMatchObject({stream_ids:[host]});
  expect(await batch.call({protocol:'tsukimi-cursor-review/v1',operation:'claim_ready',owner_id:owner})).toEqual({status:'unavailable'});
  expect(await sc('scope')).toMatchObject({stream_ids:[host,other]});
  const page=await sc('read',{query:{table:'stream',columns:['id','title','host_revision','scheduled_start_at'],where:[{column:'id',op:'in',values:[host,other]}],limit:1}}) as {rows:Record<string,unknown>[];next:string|null};
  expect(page.rows).toHaveLength(1);expect(page.rows[0]!.host_revision).toMatch(/^[0-9a-f]{32}$/);expect(page.next).toBe(host);
  const next=await sc('read',{query:{table:'stream',columns:['id'],where:[{column:'id',op:'in',values:[host,other]}],after:page.next}}) as {rows:Record<string,unknown>[];next:string|null};
  expect(next).toMatchObject({rows:[{id:other}],next:null});
});
it('proves two real restricted LOGIN identities over certificate-verified PostgreSQL TLS',async()=>{
  const a=await scheduled.call({protocol:'tsukimi-scheduled-review/v1',operation:'capabilities'});
  const b=await batch.call({protocol:'tsukimi-cursor-review/v1',operation:'capabilities'});
  expect(a).toMatchObject({role:'grok_second_pass',storage:'postgres',mode:'write',ready:true,evidence_reads:true});
  expect(b).toMatchObject({role:'cursor_batch_reviewer',storage:'postgres',mode:'write',ready:true,evidence_reads:true});
  const sessions=await admin`SELECT usename,ssl FROM pg_stat_activity JOIN pg_stat_ssl USING(pid) WHERE datname=current_database() AND usename IN('grok_second_pass','cursor_batch_reviewer')`;
  expect(sessions).toHaveLength(2);expect(sessions.every(row=>row.ssl===true)).toBe(true);
});
it('upserts exactly one current verified Twitch broadcast and defers stale evidence without changing it',async()=>{
  await sc('scope');const hosts=await observedHosts(),observed_at=new Date(Date.now()-1000).toISOString();
  const evidence={host_id:host,external_id:person,broadcaster_id:'123',handle:'external',broadcast_id:'123456',started_at:new Date(Date.now()-3600000).toISOString(),observed_at,expected_updated_at:null,title:'Verified current stream',thumbnail_url:'https://example.invalid/thumbnail.jpg'};
  expect(await sc('upsert_twitch',{hosts,evidence})).toMatchObject({status:'applied',changed:1});
  const after=await sc('read',{query:{table:'external_stream',columns:['external_streamer_id','platform_video_id','status','actual_start_at','detected_via_stream_id'],where:[{column:'platform_video_id',op:'eq',value:'123456'}]}});
  expect(after).toMatchObject({rows:[{external_streamer_id:person,platform_video_id:'123456',status:'live',detected_via_stream_id:host}]});
  expect(await sc('upsert_twitch',{hosts,evidence:{...evidence,observed_at:new Date(Date.now()-600000).toISOString()}})).toMatchObject({status:'deferred',changed:0});
});
it('uses the fixed committed cache-only reservation once and never calls a provider',async()=>{
  await admin`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,description,status,actual_start_at,detected_via_stream_id,expires_at,last_polled_at) VALUES(${person},'youtube','abcdefghijz','Synthetic host shared game','Synthetic host participates','live',now()-interval '30 minutes',${host},now()+interval '1 hour',now())`;
  await sc('scope');
  const evidence=await sc('find_collaborators',{stream_id:host,suspects:[person]}) as Record<string,unknown>;
  expect(evidence).toMatchObject({status:'evidence',mode:'cached',provider:'not_requested',usage:{search_attempts:0,ordinary_attempts:0}});
  expect(Buffer.byteLength(JSON.stringify(evidence))).toBeLessThanOrEqual(8192);
  await expect(sc('find_collaborators',{stream_id:host,suspects:[person]})).rejects.toThrow();
  const attempted=await admin`SELECT reverse_attempted FROM review_cloud.runs WHERE run_id=${scheduledRun}`;expect(attempted[0]!.reverse_attempted).toBe(true);
});
it('acknowledges one failed completion and rejects a duplicate without inventing success',async()=>{
  const owner=randomUUID(),pickup=await batch.call({protocol:'tsukimi-cursor-review/v1',operation:'claim_ready',owner_id:owner}) as {batch_id:string};
  const request={protocol:'tsukimi-cursor-review/v1',operation:'finish',batch_id:pickup.batch_id,owner_id:owner,succeeded:false};
  expect(await batch.call(request)).toEqual({acknowledged:true});
  expect(await batch.call(request)).toEqual({acknowledged:false});
  expect((await admin`SELECT state FROM cursor_review.batches WHERE id=${pickup.batch_id}`)[0]!.state).toBe('failed');
});
it('requires all observed membership fields on moves and reports native no-ops honestly',async()=>{
  await sc('scope');const hosts=await observedHosts();
  await admin`INSERT INTO stream_event(id,slug,title) VALUES(${id(200)},'old-team','Old team'),(${id(201)},'new-team','New team')`;
  await admin`INSERT INTO stream_event_stream(stream_id,event_id,added_reason,added_at) VALUES(${host},${id(200)},'manual:grok-review','2026-10-04T01:02:03.123456Z')`;
  await expect(sc('mutate',{hosts,mutations:[{table:'stream_event_stream',operation:'update',key:{stream_id:host},values:{event_id:id(201),added_reason:'manual:grok-review'},expected:{event_id:id(200),added_reason:'manual:grok-review'}}]})).rejects.toThrow();
  expect(await sc('mutate',{hosts,mutations:[{table:'stream_collaborator',operation:'update',key:{stream_id:host,raw_name:'External'},values:{external_streamer_id:person},expected:{external_streamer_id:person}}]})).toEqual({status:'unchanged',changed:0,rows:[]});
});
it('rolls back the whole correction when a later CAS fails or the observed host changes during a write',async()=>{
  await sc('scope');const hosts=await observedHosts();
  await expect(sc('mutate',{hosts,mutations:[{table:'external_streamer',operation:'update',key:{id:person},values:{display_name:'Changed'},expected:{display_name:'External'}},{table:'stream_collaborator',operation:'update',key:{stream_id:host,raw_name:'External'},values:{review_status:'rejected'},expected:{review_status:'approved'}}]})).rejects.toThrow();
  expect((await admin`SELECT display_name FROM external_streamer WHERE id=${person}`)[0]!.display_name).toBe('External');
  await admin.unsafe(`CREATE OR REPLACE FUNCTION fixture_host_changes() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$BEGIN UPDATE stream SET title='Changed concurrently' WHERE id='${host}';RETURN NEW;END$$;CREATE TRIGGER fixture_host_change BEFORE UPDATE ON stream_collaborator FOR EACH ROW EXECUTE FUNCTION fixture_host_changes()`);
  try {await expect(sc('mutate',{hosts,mutations:[{table:'stream_collaborator',operation:'update',key:{stream_id:host,raw_name:'External'},values:{review_status:'approved'},expected:{review_status:'pending'}}]})).rejects.toThrow();}
  finally {await admin.unsafe('DROP TRIGGER fixture_host_change ON stream_collaborator;DROP FUNCTION fixture_host_changes()');}
  expect((await admin`SELECT review_status FROM stream_collaborator WHERE stream_id=${host}`)[0]!.review_status).toBe('pending');
});
it('guards new global identity creation through a verified scoped collaborator and rejects unrelated identity repairs',async()=>{
  await sc('scope');const hosts=await observedHosts(),newPerson=id(40);
  await admin`INSERT INTO external_streamer(id,raw_name,display_name,platform,review_status) VALUES(${id(41)},'Unrelated','Unrelated','youtube','approved')`;
  await expect(sc('mutate',{hosts,mutations:[{table:'external_streamer',operation:'update',key:{id:id(41)},values:{display_name:'Changed'},expected:{display_name:'Unrelated'}}]})).rejects.toThrow();
  expect(await sc('mutate',{hosts,mutations:[{table:'external_streamer',operation:'insert',values:{id:newPerson,raw_name:'Verified new guest',display_name:'Verified new guest',platform:'youtube',platform_channel_id:'UCabcdefghijklmnopqrstuv',review_status:'approved',first_seen_stream_id:host,aliases:'[]'}},{table:'stream_collaborator',operation:'insert',values:{stream_id:host,raw_name:'Verified new guest',external_streamer_id:newPerson,matched_channel_id:null,confidence:1,review_status:'approved'}}]})).toMatchObject({status:'applied',changed:2});
  expect((await admin`SELECT source FROM stream_collaborator WHERE external_streamer_id=${newPerson}`)[0]!.source).toBe('manual:grok-review');
});
it('rejects oversized projections at PostgreSQL and charges only successful bounded envelopes',async()=>{
  await admin`UPDATE stream SET description=repeat('x',100000) WHERE id=${host}`;
  await sc('scope');const prior=(await admin`SELECT wire_bytes,requests FROM review_cloud.runs WHERE run_id=${scheduledRun}`)[0]!;
  await expect(sc('read',{query:{table:'stream',columns:['description'],where:[{column:'id',op:'eq',value:host}]}})).rejects.toThrow();
  const after=(await admin`SELECT wire_bytes,requests FROM review_cloud.runs WHERE run_id=${scheduledRun}`)[0]!;expect(after.wire_bytes).toBe(prior.wire_bytes);expect(after.requests).toBe(prior.requests+1);
});
it('rolls back an effective write on wire-budget denial while preserving consumed admission',async()=>{
  await sc('scope');const hosts=await observedHosts();await admin`UPDATE review_cloud.runs SET wire_bytes=1048576 WHERE run_id=${scheduledRun}`;
  await expect(sc('mutate',{hosts,mutations:[{table:'stream_collaborator',operation:'update',key:{stream_id:host,raw_name:'External'},values:{review_status:'approved'},expected:{review_status:'pending'}}]})).rejects.toThrow();
  expect((await admin`SELECT review_status FROM stream_collaborator WHERE stream_id=${host}`)[0]!.review_status).toBe('pending');
});

// Failure/expected-outcome and quota plan predates these tests and the seam:
// output/mcp-events-feasibility-20261005/precommit-wire-plan.md.
it('preserves default HTTP bytes and commits a trusted full multibyte MCP wire charged exactly once',async()=>{
  const request={protocol:'tsukimi-scheduled-review/v1',operation:'capabilities'};
  const result=await scheduled.call(request),legacy=JSON.stringify({protocol:request.protocol,result});
  expect(Number((await admin`SELECT wire_bytes FROM review_cloud.daily WHERE role_name='grok_second_pass'`)[0]!.wire_bytes)).toBe(Buffer.byteLength(legacy));
  await sc('scope');const hosts=await observedHosts();
  const prior=(await admin`SELECT wire_bytes,requests FROM review_cloud.runs WHERE run_id=${scheduledRun}`)[0]!;
  let serialized=0,expectedWire='';
  const wire=await scheduled.callWire({protocol:request.protocol,operation:'mutate',run_id:scheduledRun,hosts,
    mutations:[{table:'stream_collaborator',operation:'update',key:{stream_id:host,raw_name:'External'},values:{review_status:'approved'},expected:{review_status:'pending'}}]},
  envelope=>{serialized++;expectedWire=JSON.stringify({jsonrpc:'2.0',id:'trusted-call-id',result:{content:[{type:'text',text:JSON.stringify(envelope)+' 日本語 🌓'}]}});return expectedWire;});
  expect(wire).toBe(expectedWire);expect(serialized).toBe(1);expect(Buffer.byteLength(wire)).toBeGreaterThan(wire.length);
  expect(JSON.parse(JSON.parse(wire).result.content[0].text.slice(0,-' 日本語 🌓'.length))).toMatchObject({protocol:request.protocol,result:{status:'applied',changed:1}});
  const after=(await admin`SELECT wire_bytes,requests FROM review_cloud.runs WHERE run_id=${scheduledRun}`)[0]!;
  expect(after.wire_bytes-prior.wire_bytes).toBe(Buffer.byteLength(wire));expect(after.requests-prior.requests).toBe(1);
  expect((await admin`SELECT review_status FROM stream_collaborator WHERE stream_id=${host}`)[0]!.review_status).toBe('approved');
  expect(await sc('read',{query:{table:'stream_collaborator',columns:['review_status'],where:[{column:'stream_id',op:'eq',value:host}]}})).toMatchObject({rows:[{review_status:'approved'}]});
});

it('rolls back effective corrections for invalid, nonfinite and oversized trusted serialization without charging bytes',async()=>{
  await sc('scope');const hosts=await observedHosts();
  const request={protocol:'tsukimi-scheduled-review/v1',operation:'mutate',run_id:scheduledRun,hosts,
    mutations:[{table:'stream_collaborator',operation:'update',key:{stream_id:host,raw_name:'External'},values:{review_status:'approved'},expected:{review_status:'pending'}}]};
  const badWires:unknown[]=[undefined,Buffer.from('{}'),'{','{"result":Infinity}','null','[]','"scalar"','{"text":"\ud800"}','{"text":"\u0000"}',JSON.stringify({text:'日'.repeat(90000)})];
  for(const bad of badWires){
    const prior=(await admin`SELECT wire_bytes,requests FROM review_cloud.runs WHERE run_id=${scheduledRun}`)[0]!;
    await expect(scheduled.callWire(request,()=>bad as string)).rejects.toThrow('review_outcome_unknown');
    const after=(await admin`SELECT wire_bytes,requests FROM review_cloud.runs WHERE run_id=${scheduledRun}`)[0]!;
    expect(after.wire_bytes).toBe(prior.wire_bytes);expect(after.requests).toBe(prior.requests+1);
    expect((await admin`SELECT review_status FROM stream_collaborator WHERE stream_id=${host}`)[0]!.review_status).toBe('pending');
  }
  await expect(scheduled.callWire(request,()=>{throw Error('synthetic-private-serializer-error');})).rejects.toThrow('review_outcome_unknown');
  expect((await admin`SELECT review_status FROM stream_collaborator WHERE stream_id=${host}`)[0]!.review_status).toBe('pending');
  const before=(await admin`SELECT requests FROM review_cloud.runs WHERE run_id=${scheduledRun}`)[0]!.requests;
  await expect(scheduled.call({...request,serializeResponse:'untrusted-field'})).rejects.toThrow();
  expect((await admin`SELECT requests FROM review_cloud.runs WHERE run_id=${scheduledRun}`)[0]!.requests).toBe(before);
});

it('enforces exact batch and scheduled UTF8 wire caps before charging using the existing SQL path',async()=>{
  for(const [store,role,protocol,limit]of [[batch,'cursor_batch_reviewer','tsukimi-cursor-review/v1',65536],[scheduled,'grok_second_pass','tsukimi-scheduled-review/v1',262144]] as const){
    const overhead=Buffer.byteLength(JSON.stringify({padding:''})),wire=JSON.stringify({padding:'x'.repeat(limit-overhead)}),request={protocol,operation:'capabilities'};
    const before=(await admin`SELECT wire_bytes FROM review_cloud.daily WHERE role_name=${role}`)[0]!.wire_bytes;
    wireMetrics.statements=0;wireMetrics.frames=0;wireMetrics.enabled=true;
    let statements=0;
    try {expect(await store.callWire(request,()=>wire)).toBe(wire);statements=wireMetrics.statements;}finally {wireMetrics.enabled=false;}
    expect(Buffer.byteLength(wire)).toBe(limit);expect(statements).toBe(16);
    expect((await admin`SELECT wire_bytes FROM review_cloud.daily WHERE role_name=${role}`)[0]!.wire_bytes-before).toBe(limit);
    for(const overflow of [JSON.stringify({padding:'x'.repeat(limit-overhead+1)}),JSON.stringify({padding:'日'.repeat(Math.ceil(limit/3))})]){
      expect(Buffer.byteLength(overflow)).toBeGreaterThan(limit);
      if(overflow.includes('日'))expect(overflow.length).toBeLessThan(limit);
      await expect(store.callWire(request,()=>overflow)).rejects.toThrow('review_outcome_unknown');
      expect((await admin`SELECT wire_bytes FROM review_cloud.daily WHERE role_name=${role}`)[0]!.wire_bytes-before).toBe(limit);
    }
  }
});
it('rejects wrong-owner and expired authority with no product mutation',async()=>{
  const owner=randomUUID(),pickup=await batch.call({protocol:'tsukimi-cursor-review/v1',operation:'claim_ready',owner_id:owner}) as {batch_id:string};
  await expect(batch.call({protocol:'tsukimi-cursor-review/v1',operation:'scope',batch_id:pickup.batch_id,owner_id:randomUUID()})).rejects.toThrow();
  await admin`UPDATE cursor_review.batches SET lease_until=now()-interval '1 second' WHERE id=${pickup.batch_id}`;
  await expect(batch.call({protocol:'tsukimi-cursor-review/v1',operation:'scope',batch_id:pickup.batch_id,owner_id:owner})).rejects.toThrow();
  expect((await admin`SELECT review_status FROM stream_collaborator WHERE stream_id=${host}`)[0]!.review_status).toBe('pending');
});
it('rejects broad table/SQL/connection fields and untrusted certificate chains without fallback',async()=>{
  await expect(scheduled.call({protocol:'tsukimi-scheduled-review/v1',operation:'read',run_id:scheduledRun,query:{table:'private_sentinel',columns:['secret'],where:[{column:'secret',op:'eq',value:'synthetic-private'}]}})).rejects.toThrow();
  await expect(scheduled.call({protocol:'tsukimi-scheduled-review/v1',operation:'capabilities',sql:'SELECT 1'})).rejects.toThrow();
  const untrusted=createPostgresScheduledReviewer(url('grok_second_pass'),{mode:'write',ready:true});
  try {await expect(untrusted.call({protocol:'tsukimi-scheduled-review/v1',operation:'capabilities'})).rejects.toThrow();}finally {await untrusted.close();}
  expect(()=>createPostgresScheduledReviewer(url('cursor_batch_reviewer'),{tlsCa:ca})).toThrow('Invalid restricted reviewer connection');
});
it('enforces an absolute PostgreSQL transaction deadline, awaits rollback and reuses the pool safely',async()=>{
  await sc('scope');const hosts=await observedHosts();
  await admin.unsafe(`CREATE OR REPLACE FUNCTION fixture_slow_write() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN PERFORM pg_sleep(2.6);RETURN NEW;END$$;CREATE TRIGGER fixture_slow_write BEFORE INSERT OR UPDATE ON external_streamer FOR EACH ROW EXECUTE FUNCTION fixture_slow_write()`);
  const began=Date.now();
  try {await expect(sc('mutate',{hosts,mutations:[{table:'external_streamer',operation:'update',key:{id:person},values:{display_name:'Slow first'},expected:{display_name:'External'}},{table:'external_streamer',operation:'insert',values:{id:id(44),first_seen_stream_id:host,raw_name:'Slow second',display_name:'Slow second',platform:'youtube',review_status:'approved',aliases:'[]'}}]})).rejects.toThrow();}
  finally {await admin.unsafe('DROP TRIGGER fixture_slow_write ON external_streamer;DROP FUNCTION fixture_slow_write()');}
  expect(Date.now()-began).toBeLessThan(7500);expect((await admin`SELECT display_name FROM external_streamer WHERE id=${person}`)[0]!.display_name).toBe('External');
  expect(await scheduled.call({protocol:'tsukimi-scheduled-review/v1',operation:'capabilities'})).toMatchObject({ready:true});
},15000);

it('records bounded preparation SQL statements and DataRow bytes without SQL or credentials',async()=>{
  const samples:Record<string,unknown>={};
  const measure=async(name:string,request:Record<string,unknown>)=>{
    wireMetrics.statements=0;wireMetrics.frames=0;wireMetrics.fieldBytes=0;wireMetrics.enabled=true;
    try {const result=await (request.protocol==='tsukimi-cursor-review/v1'?batch:scheduled).call(request);samples[name]={sql_statements:wireMetrics.statements,query_frames:wireMetrics.frames,postgres_data_value_bytes:wireMetrics.fieldBytes,http_envelope_bytes:Buffer.byteLength(JSON.stringify({protocol:request.protocol,result}))};}
    finally {wireMetrics.enabled=false;}
  };
  await measure('batch_capabilities',{protocol:'tsukimi-cursor-review/v1',operation:'capabilities'});
  await measure('scheduled_capabilities',{protocol:'tsukimi-scheduled-review/v1',operation:'capabilities'});
  await measure('scheduled_scope',{protocol:'tsukimi-scheduled-review/v1',operation:'scope',run_id:scheduledRun});
  await admin.unsafe('DELETE FROM cursor_review.groups');
  await measure('batch_empty_pickup',{protocol:'tsukimi-cursor-review/v1',operation:'claim_ready',owner_id:randomUUID()});
  for(const sample of Object.values(samples) as {sql_statements:number;postgres_data_value_bytes:number}[]){expect(sample.sql_statements).toBeGreaterThan(0);expect(sample.postgres_data_value_bytes).toBeGreaterThan(0);}
  console.log('bounded gateway protocol observations',JSON.stringify(samples));
});

it('fails a complete scope at4097 rows without truncation or resetting its fixed run lease',async()=>{
  await admin.unsafe(`INSERT INTO stream(id,channel_id,title,status,platform,scheduled_start_at) SELECT gen_random_uuid(),'${hostChannel}','Future synthetic schedule','scheduled','youtube',now()+interval '90 days' FROM generate_series(1,4095)`);
  await expect(sc('scope')).rejects.toThrow('review_outcome_unknown');
  expect((await admin`SELECT count(*)::int count FROM review_cloud.runs WHERE run_id=${scheduledRun}`)[0]!.count).toBe(1);
});
it('blocks report-only product writes while retaining explicit batch bookkeeping',async()=>{
  const report=createPostgresCursorReviewer(url('cursor_batch_reviewer'),{mode:'report-only',ready:true,tlsCa:ca});
  try {
    const owner=randomUUID(),pickup=await report.call({protocol:'tsukimi-cursor-review/v1',operation:'claim_ready',owner_id:owner}) as {batch_id:string};
    const page=await report.call({protocol:'tsukimi-cursor-review/v1',operation:'read',batch_id:pickup.batch_id,owner_id:owner,query:{table:'stream',columns:['host_revision'],where:[{column:'id',op:'eq',value:host}]}}) as {rows:{host_revision:string}[]};
    await expect(report.call({protocol:'tsukimi-cursor-review/v1',operation:'mutate',batch_id:pickup.batch_id,owner_id:owner,hosts:[{stream_id:host,host_revision:page.rows[0]!.host_revision}],mutations:[{table:'stream_collaborator',operation:'update',key:{stream_id:host,raw_name:'External'},values:{review_status:'approved'},expected:{review_status:'pending'}}]})).rejects.toThrow('review_report_only');
    expect(await report.call({protocol:'tsukimi-cursor-review/v1',operation:'finish',batch_id:pickup.batch_id,owner_id:owner,succeeded:false})).toEqual({acknowledged:true});
    expect((await admin`SELECT review_status FROM stream_collaborator WHERE stream_id=${host}`)[0]!.review_status).toBe('pending');
  }finally {await report.close();}
});
it('sanitizes malformed trusted connection configuration without retaining credential-bearing input',()=>{
  const invalid='synthetic-secret invalid URL';let caught:unknown;
  try {createPostgresScheduledReviewer(invalid);}catch(error){caught=error;}
  expect(caught).toBeInstanceOf(Error);expect((caught as Error).message).toBe('Invalid restricted reviewer connection');expect(JSON.stringify(caught)).not.toContain('synthetic-secret');
});

it('keeps private control transactions on the verified restricted role and refuses private table reads or closed admission',async()=>{
  const transaction=(scheduled as any).controlTransaction;
  expect(typeof transaction).toBe('function');
  const proof=await transaction(async(q:(statement:string)=>Promise<any[]>)=>{
    const rows=await q("SELECT current_user role,session_user login,current_setting('transaction_timeout') deadline,current_setting('lock_timeout') lock_deadline");return rows[0];
  });
  expect(proof).toMatchObject({role:'grok_second_pass',login:'grok_second_pass',deadline:'5s',lock_deadline:'1s'});
  await expect(transaction(async(q:(statement:string)=>Promise<any[]>)=>q('SELECT secret FROM public.private_sentinel'))).rejects.toThrow();
  expect(await scheduled.call({protocol:'tsukimi-scheduled-review/v1',operation:'capabilities'})).toMatchObject({ready:true});
  const closed=createPostgresScheduledReviewer(url('grok_second_pass'),{mode:'report-only',tlsCa:ca});
  await closed.close();await expect((closed as any).controlTransaction(async()=>true)).rejects.toThrow('review_outcome_unknown');
});

it('preserves all borrowed cluster role authentication and privileges across the real LOGIN fixture',async()=>{
  if(!parentProof)return;
  const rows=await parentProof.unsafe(`SELECT NOT EXISTS(
    (SELECT rolname,rolcanlogin,rolsuper,rolcreaterole,rolcreatedb,rolbypassrls,rolpassword FROM gateway_fixture_role_observation
      EXCEPT SELECT rolname,rolcanlogin,rolsuper,rolcreaterole,rolcreatedb,rolbypassrls,rolpassword FROM pg_authid WHERE rolname IN('cursor_batch_reviewer','grok_second_pass','anon','authenticated','service_role'))
    UNION ALL
    (SELECT rolname,rolcanlogin,rolsuper,rolcreaterole,rolcreatedb,rolbypassrls,rolpassword FROM pg_authid WHERE rolname IN('cursor_batch_reviewer','grok_second_pass','anon','authenticated','service_role')
      EXCEPT SELECT rolname,rolcanlogin,rolsuper,rolcreaterole,rolcreatedb,rolbypassrls,rolpassword FROM gateway_fixture_role_observation)) unchanged`);
  expect(rows[0]!.unchanged).toBe(true); // Only boolean proof leaves the DB.
});
// Failure plan before store fix: a500KiB existing classification field must
// yield only a bounded marker from PostgreSQL, reject without any correction,
// and retain its audit. A JS-side rejection after fetching it is insufficient.
it('bounds existing classification fields before PostgreSQL emission and preserves the row on rejection',async()=>{
  await admin`UPDATE stream_classification SET game_canonical=repeat('x',512000) WHERE stream_id=${host}`;
  const observed=(await admin`SELECT md5(row_to_json(sc)::text) revision,md5(raw_json::text) audit FROM stream_classification sc WHERE stream_id=${host}`)[0]!;
  await sc('scope');const hosts=await observedHosts();
  let rejected=false;wireMetrics.statements=0;wireMetrics.frames=0;wireMetrics.fieldBytes=0;wireMetrics.enabled=true;
  try {await sc('classification',{stream_id:host,host_revision:hosts[0]!.host_revision,expected_revision:observed.revision,reason:'Verified established mapping',value:{stream_type:'gaming',game_canonical:'Established',resolved_topic_slug:'established'}});}catch {rejected=true;}finally {wireMetrics.enabled=false;}
  expect({rejected,bounded_data_row:wireMetrics.fieldBytes<=49152}).toEqual({rejected:true,bounded_data_row:true});
  const after=(await admin`SELECT md5(row_to_json(sc)::text) revision,md5(raw_json::text) audit FROM stream_classification sc WHERE stream_id=${host}`)[0]!;
  expect(after.revision).toBe(observed.revision);expect(after.audit).toBe(observed.audit);
});
