import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync,existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
const req=createRequire(new URL('../../apps/worker/package.json',import.meta.url)),postgres=req('postgres'),id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const pg=(process.env.D1_AUTH_TEST_POSTGRES_BIN||['/opt/homebrew/opt/postgresql@17/bin','/usr/lib/postgresql/17/bin'].find(p=>existsSync(p+'/initdb'))||'')+'/',sourceId=id(1),namespace='local-auth';
test('real PostgreSQL 17 two-connection source capture/claim and operator seed snapshot',{skip:!existsSync(pg+'initdb')?'Requires local PostgreSQL17 binaries; set D1_AUTH_TEST_POSTGRES_BIN':false},async t=>{
 assert.match(spawnSync(pg+'postgres',['--version'],{encoding:'utf8'}).stdout,/PostgreSQL\) (1[7-9]|[2-9][0-9])\./,'PostgreSQL17+ required');const dir=mkdtempSync((existsSync('/private/tmp')?'/private/tmp':tmpdir())+'/auth-sync-pg-');let started=false,a,b;
 const run=(name,args)=>{const r=spawnSync(pg+name,args,{encoding:'utf8',env:{PATH:process.env.PATH,TMPDIR:tmpdir(),LC_ALL:'C',LANG:'C'},timeout:30000});assert.equal(r.status,0,(r.stderr||r.stdout)+(existsSync(dir+'/server.log')?readFileSync(dir+'/server.log','utf8'):''))};
 try{
  const server=createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));run('initdb',['-D',dir+'/data','-A','trust','-U','postgres','--no-locale','-E','UTF8']);run('pg_ctl',['-D',dir+'/data','-l',dir+'/server.log','-o',`-h 127.0.0.1 -p ${port} -k ${dir}`,'-w','start']);started=true;
  const options={host:'127.0.0.1',port,database:'postgres',username:'postgres',max:1,prepare:false,connection:{statement_timeout:5000,lock_timeout:3000}};a=postgres(options);b=postgres(options);
  await a.unsafe('CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY);CREATE ROLE supabase_auth_admin;GRANT USAGE ON SCHEMA auth TO supabase_auth_admin;GRANT SELECT,DELETE ON auth.users TO supabase_auth_admin;CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;');await a.unsafe("SET d1_auth_bridge.install_attestation='auth-users-delete-trigger-role-verified'");await a.unsafe("SET d1_auth_bridge.source_id='"+sourceId+"';SET d1_auth_bridge.namespace='"+namespace+"'");await a.unsafe(readFileSync(new URL('./source-auth-outbox.sql',import.meta.url),'utf8'));await a.unsafe('UPDATE d1_auth_bridge.control SET enabled=true');
  const claim=(db,id)=>db`SELECT d1_auth_bridge.claim(${sourceId}::uuid,${namespace},${id}::uuid) value`.then(x=>x[0].value);
  await t.test('deleting transaction holds source fence; two claims cannot own same events',async()=>{
   await a`INSERT INTO auth.users(id) VALUES(${id(10)})`;await a.unsafe('BEGIN;SET LOCAL ROLE supabase_auth_admin;');await a`DELETE FROM auth.users WHERE id=${id(10)}`;
   let done=false;const pending=claim(b,id(501)).then(x=>{done=true;return x});await new Promise(r=>setTimeout(r,75));assert.equal(done,false);await a.unsafe('COMMIT');const first=await pending;assert.equal(first.events.length,1);
   const second=await claim(a,id(502));assert.equal(second.status,'blocked');assert.equal(second.claimId,id(501));
   const proof={...first.events[0],sourceId,namespace,generation:id(2),barrierOperationId:first.events[0].eventId};await a`SELECT d1_auth_bridge.ack(${sourceId}::uuid,${namespace},${id(501)}::uuid,${JSON.stringify([proof])}::text::jsonb)`;
  });
  await t.test('later events survive earlier acknowledgement; cap five, partial ack remains blocked, bad clock/rate refuses',async()=>{
   for(let n=11;n<18;n++)await a`INSERT INTO auth.users(id) VALUES(${id(n)})`;await a`DELETE FROM auth.users WHERE id<>${id(999)}`;await a.unsafe("UPDATE d1_auth_bridge.control SET last_poll=clock_timestamp()-interval '901 seconds'");
   const c=await claim(a,id(503));assert.equal(c.events.length,5);const proof={...c.events[0],sourceId,namespace,generation:id(2),barrierOperationId:c.events[0].eventId};await a`SELECT d1_auth_bridge.ack(${sourceId}::uuid,${namespace},${id(503)}::uuid,${JSON.stringify([proof])}::text::jsonb)`;assert.equal((await claim(b,id(504))).status,'blocked');
   const proofs=c.events.map(e=>({...e,sourceId,namespace,generation:id(2),barrierOperationId:e.eventId}));await a`SELECT d1_auth_bridge.ack(${sourceId}::uuid,${namespace},${id(503)}::uuid,${JSON.stringify(proofs)}::text::jsonb)`;
   await a.unsafe("UPDATE d1_auth_bridge.control SET last_poll=clock_timestamp()+interval '1 hour'");assert.equal((await claim(b,id(505))).status,'deferred');await a.unsafe("UPDATE d1_auth_bridge.control SET last_poll=clock_timestamp()-interval '901 seconds',polls=96,poll_day=(clock_timestamp() AT TIME ZONE 'UTC')::date");assert.equal((await claim(b,id(506))).status,'deferred');
   await a.unsafe('UPDATE d1_auth_bridge.control SET polls=0');const last=await claim(a,id(507));assert.equal(last.events.length,2);
  });
  await t.test('execute-only delivery role cannot read raw tables',async()=>{
   await a.unsafe('SET ROLE d1_auth_bridge_delivery');await assert.rejects(a.unsafe('SELECT * FROM d1_auth_bridge.event'),/permission/);const inspected=await a`SELECT d1_auth_bridge.inspect_claim(${sourceId}::uuid,${namespace},${id(501)}::uuid) value`;assert.equal(inspected[0].value.events.length,1);await a.unsafe('RESET ROLE');
  });
  // Owner decision 2026-10-01: no outbox. The seed reads confirmed, live Auth users and historical
  // orphan profiles from the export snapshot itself; it never reads d1_auth_bridge events.
  await t.test('operator seed: confirmed live Auth users and orphan profiles from the snapshot only, empty events, refuses outside one',async()=>{
   await a.unsafe('ALTER TABLE auth.users ADD COLUMN email_confirmed_at timestamptz,ADD COLUMN phone_confirmed_at timestamptz,ADD COLUMN deleted_at timestamptz;CREATE TABLE public.user_profile(id uuid PRIMARY KEY,supabase_user_id uuid NOT NULL UNIQUE)');
   await a.unsafe("INSERT INTO auth.users(id,email_confirmed_at,phone_confirmed_at,deleted_at) VALUES($1,now(),NULL,NULL),($2,NULL,now(),NULL),($3,NULL,NULL,NULL),($4,now(),NULL,now())",[id(30),id(31),id(32),id(33)]);
   await a.unsafe('INSERT INTO public.user_profile VALUES($1,$2),($3,$4)',[id(40),id(30),id(41),id(50)]);
   const query=readFileSync(new URL('./source-auth-seed.sql',import.meta.url),'utf8'),args=[sourceId,namespace,id(2),'local-snapshot','a'.repeat(64),null];
   assert.equal(query.includes('d1_auth_bridge'),false,'the seed does not depend on the outbox');
   assert.equal((await a.unsafe(query,args)).length,0,'refused outside a read-only repeatable-read snapshot');
   await a.unsafe('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');const rows=await a.unsafe(query,args);await a.unsafe('COMMIT');
   assert.equal(rows.length,1);const row=rows[0];
   assert.deepEqual(row.manifest,{sourceId,namespace,generation:id(2),snapshotId:'local-snapshot',catalogHash:'a'.repeat(64),previousGeneration:null,identities:[id(30),id(31)],events:[]});
   assert.deepEqual(row.orphans,[{authId:id(50),profileId:id(41)}]);assert.equal(row.unconfirmed_profiles,0);
   await a.unsafe('INSERT INTO public.user_profile VALUES($1,$2)',[id(42),id(32)]);
   await a.unsafe('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');const unconfirmed=(await a.unsafe(query,args))[0];await a.unsafe('COMMIT');
   assert.equal(unconfirmed.unconfirmed_profiles,1,'an existing unconfirmed Auth user with a profile is reported, never an orphan');assert.deepEqual(unconfirmed.orphans,[{authId:id(50),profileId:id(41)}]);
  });
 }finally{await a?.end({timeout:2});await b?.end({timeout:2});if(started)run('pg_ctl',['-D',dir+'/data','-m','immediate','-w','stop']);rmSync(dir,{recursive:true,force:true});}
});
