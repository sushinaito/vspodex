import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {afterAll,beforeAll,beforeEach,expect,it} from 'vitest';
const db=new PGlite();
const id='00000000-0000-4000-8000-000000000001';
const other='00000000-0000-4000-8000-000000000002';
const load=(file:string)=>readFileSync(new URL('../../../../packages/db/migrations/'+file,import.meta.url),'utf8');
beforeAll(async()=>{
 await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE grok_second_pass LOGIN;CREATE ROLE cursor_batch_reviewer LOGIN;
 CREATE TABLE channel(id uuid PRIMARY KEY,is_active boolean,review_status text);
 CREATE TABLE stream(id uuid PRIMARY KEY,channel_id uuid,is_hidden boolean,status text,actual_start_at timestamptz,scheduled_start_at timestamptz);
 INSERT INTO channel VALUES('${id}',true,'approved');
 INSERT INTO stream VALUES('${id}','${id}',false,'live',now(),NULL);
 CREATE SCHEMA cursor_review;
 CREATE TABLE cursor_review.batches(id uuid,owner_id uuid,state text,lease_until timestamptz,stream_ids uuid[]);
 INSERT INTO cursor_review.batches VALUES('${id}','${id}','running',now()+interval '10 minutes',ARRAY['${id}'::uuid]);`);
 // Exercise the actual deployed guard, not a permissive test stub.
 const migration=load('0074_cursor_live_batches.sql');
 const guard=migration.slice(migration.indexOf('CREATE OR REPLACE FUNCTION cursor_review.assert_owner()'),migration.indexOf('CREATE OR REPLACE FUNCTION cursor_review.finish_batch('));
 await db.exec(guard);
 await db.exec(load('0095_reverse_collaborator_evidence.sql'));
 await db.exec(load('0096_cursor_reverse_evidence.sql'));
});
afterAll(()=>db.close());
beforeEach(async()=>{await db.exec('SET SESSION AUTHORIZATION postgres');await db.exec('RESET ROLE');});
const query=async(sql:string)=>(await db.query(sql)).rows;
it('requires an actual dedicated login, without granting counter or editorial writes',async()=>{
 await expect(query(`SELECT reserve_cursor_reverse_evidence('${id}')`)).rejects.toThrow('Unsupported Cursor connection');
 await db.exec('SET ROLE grok_second_pass');
 await expect(query(`SELECT reserve_cursor_reverse_evidence('${id}')`)).rejects.toThrow('Unsupported Cursor connection');
 await db.exec('RESET ROLE;SET SESSION AUTHORIZATION grok_second_pass');
 expect((await query(`SELECT reserve_cursor_reverse_evidence('${id}') AS ok`))[0]).toEqual({ok:'admitted'});
 await expect(query('UPDATE reverse_collaborator_budget SET lookups=0')).rejects.toThrow();
 await expect(query(`UPDATE stream SET status='ended'`)).rejects.toThrow();
 await expect(query(`SELECT reserve_reverse_collaborator('search','abcdef',60000)`)).rejects.toThrow();
 await db.exec('SET SESSION AUTHORIZATION postgres');
});
it('batch reservations enforce current ownership and exact claimed stream',async()=>{
 await db.exec('SET SESSION AUTHORIZATION cursor_batch_reviewer');
 await expect(query(`SELECT reserve_cursor_reverse_evidence('${id}')`)).rejects.toThrow('ownership missing or expired');
 await expect(query(`SELECT reserve_cursor_reverse_evidence('${other}','${id}','${id}')`)).rejects.toThrow('outside Cursor batch');
 expect((await query(`SELECT reserve_cursor_reverse_evidence('${id}','${id}','${id}') AS ok`))[0]).toEqual({ok:'admitted'});
 await db.exec('SET SESSION AUTHORIZATION postgres');
 await db.exec("UPDATE cursor_review.batches SET lease_until=now()-interval '1 minute'");
 await db.exec('SET SESSION AUTHORIZATION cursor_batch_reviewer');
 await expect(query(`SELECT reserve_cursor_reverse_evidence('${id}','${id}','${id}')`)).rejects.toThrow('ownership missing or expired');
 await db.exec('SET SESSION AUTHORIZATION postgres');
});
it('shares the 20 lookup cap, rejects hidden/out-of-window hosts and future dates',async()=>{
 await db.exec('UPDATE reverse_collaborator_budget SET lookups=19');
 await db.exec('SET SESSION AUTHORIZATION grok_second_pass');
 expect((await query(`SELECT reserve_cursor_reverse_evidence('${id}') AS ok`))[0]).toEqual({ok:'admitted'});
 expect((await query(`SELECT reserve_cursor_reverse_evidence('${id}') AS ok`))[0]).toEqual({ok:'lookup_budget_denied'});
 await db.exec('SET SESSION AUTHORIZATION postgres;UPDATE reverse_collaborator_budget SET lookups=0;UPDATE stream SET is_hidden=true');
 await db.exec('SET SESSION AUTHORIZATION grok_second_pass');
 expect((await query(`SELECT reserve_cursor_reverse_evidence('${id}') AS ok`))[0]).toEqual({ok:'out_of_scope'});
 await db.exec("SET SESSION AUTHORIZATION postgres;UPDATE stream SET is_hidden=false,actual_start_at=now()-interval '2 days'");
 await db.exec('SET SESSION AUTHORIZATION grok_second_pass');
 expect((await query(`SELECT reserve_cursor_reverse_evidence('${id}') AS ok`))[0]).toEqual({ok:'out_of_scope'});
 await db.exec("SET SESSION AUTHORIZATION postgres;UPDATE stream SET actual_start_at=now();UPDATE reverse_collaborator_budget SET usage_date=usage_date+2");
 await db.exec('SET SESSION AUTHORIZATION grok_second_pass');
 expect((await query(`SELECT reserve_cursor_reverse_evidence('${id}') AS ok`))[0]).toEqual({ok:'lookup_budget_denied'});
 await db.exec('SET SESSION AUTHORIZATION postgres');
});

it('adapter preserves SQL scope denial with zero lookups and actual budget denial',async()=>{
 const {execute}=await import(new URL('../../../../docs/automations/grok-second-pass/evidence/find-collaborators.mjs',import.meta.url).href);
 await db.exec("UPDATE reverse_collaborator_budget SET usage_date=(now() AT TIME ZONE 'America/Los_Angeles')::date,lookups=0;UPDATE stream SET actual_start_at=now()+interval '2 days'");
 const request={mode:'scheduled',stream_id:id,run_id:id};
 let calls=0;
 const run=()=>execute(request,'postgres://grok_second_pass:test@localhost/test',{claim:()=>{},query:async(statement:string)=>{
   expect(statement).toContain('SELECT public.reserve_cursor_reverse_evidence');calls++;
   const result=await query(`SELECT reserve_cursor_reverse_evidence('${id}') AS disposition`);
   return (result[0] as {disposition:string}).disposition;
 }});
 await db.exec('SET SESSION AUTHORIZATION grok_second_pass');
 expect(await run()).toEqual({status:'out_of_scope',complete:false,candidates:[]});expect(calls).toBe(1);
 await db.exec('SET SESSION AUTHORIZATION postgres');
 expect((await query('SELECT lookups FROM reverse_collaborator_budget'))[0]).toEqual({lookups:0});
 await db.exec('UPDATE stream SET actual_start_at=now();UPDATE reverse_collaborator_budget SET lookups=20');
 await db.exec('SET SESSION AUTHORIZATION grok_second_pass');
 expect(await run()).toEqual({status:'lookup_budget_denied',complete:false,candidates:[]});expect(calls).toBe(2);
 await db.exec('SET SESSION AUTHORIZATION postgres');
 expect((await query('SELECT lookups FROM reverse_collaborator_budget'))[0]).toEqual({lookups:20});
});
