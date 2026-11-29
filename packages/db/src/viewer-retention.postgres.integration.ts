import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import postgres from 'postgres';
import {beforeAll,beforeEach,afterAll,expect,test} from 'vitest';
const raw=process.env.TSUKIMI_TEST_DATABASE_URL;
if(!raw || !['localhost','127.0.0.1'].includes(new URL(raw).hostname) || new URL(raw).pathname!=='/tsukimi_pr_test')throw Error('Disposable PostgreSQL required');
const ns=`viewer_${randomUUID().replaceAll('-','')}`;
const pg=postgres(raw,{max:1,prepare:false,onnotice:()=>{},connection:{search_path:ns,statement_timeout:5000}});
const peer=postgres(raw,{max:1,prepare:false,onnotice:()=>{},connection:{search_path:ns,statement_timeout:5000}});
const id='11111111-1111-1111-1111-111111111111',other='22222222-2222-2222-2222-222222222222';
const migration=readFileSync(new URL('../migrations/0091_viewer_snapshot_rollups.sql',import.meta.url),'utf8').replaceAll('public.',`${ns}.`);
beforeAll(async()=>{
 await pg.unsafe(`CREATE SCHEMA ${ns};CREATE TABLE stream(id uuid PRIMARY KEY);
 CREATE TABLE stream_viewer_snapshot(stream_id uuid REFERENCES stream(id) ON DELETE CASCADE,sampled_at timestamptz,viewers int,PRIMARY KEY(stream_id,sampled_at));
 DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon;END IF;
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated;END IF;
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role;END IF;
 END $$;`);
 await pg.unsafe(migration);
});
beforeEach(async()=>{
 await pg`TRUNCATE stream_viewer_snapshot,stream_viewer_rollup,stream CASCADE`;
 await pg`UPDATE viewer_retention_state SET enabled=true,last_stream_id=NULL,last_bucket_start=NULL`;
 await pg`INSERT INTO stream VALUES(${id}::uuid),(${other}::uuid)`;
});
afterAll(async()=>{await peer.end();await pg.unsafe(`DROP SCHEMA ${ns} CASCADE`);await pg.end();});
async function seed(values:number[],stream=id,age=45,baseMinutes=0) {
 for(const [i,value] of values.entries()) await pg`INSERT INTO stream_viewer_snapshot VALUES(${stream}::uuid,
 date_bin(interval '5 minutes',now()-${age}*interval '1 day','2000-01-01'::timestamptz)+${baseMinutes}*interval '1 minute'+${i}*interval '30 seconds',${value})`;
}
async function run(stream:string|null=id,limit=6000) {return (await pg.unsafe(`SELECT ${ns}.maintain_viewer_snapshots($1,180,$2::uuid) AS receipt`,[limit,stream]))[0]!.receipt;}
async function state(){return {raw:await pg`SELECT * FROM stream_viewer_snapshot ORDER BY stream_id,sampled_at`,rollup:await pg`SELECT * FROM stream_viewer_rollup ORDER BY stream_id,bucket_start`};}
test('dense historical bucket preserves count/sum/first/last/extrema and exact observation times',async()=>{
 await seed([40,100,10,70]);const before=await state();expect(await run()).toMatchObject({rolled:4,buckets:1});
 const after=await state();expect(after.raw).toHaveLength(0);expect(after.rollup).toHaveLength(1);
 expect(after.rollup[0]).toMatchObject({first_viewers:40,last_viewers:70,min_viewers:10,max_viewers:100,sample_count:4,viewer_sum:'220',
 first_at:before.raw[0]!.sampled_at,last_at:before.raw[3]!.sampled_at,min_at:before.raw[2]!.sampled_at,max_at:before.raw[1]!.sampled_at});
 expect(await run()).toMatchObject({rolled:0,buckets:0});expect(await state()).toEqual(after);
});
test('recent and sparse history are left byte-for-byte unchanged',async()=>{
 await seed([1,2,3]);await seed([1,2,3,4],other,7);const before=await state();await run();await run(other);expect(await state()).toEqual(before);
});
test('late distinct samples merge exactly once, keeping earlier extrema timestamps on ties',async()=>{
 await seed([40,100,10,70]);await run();const before=(await state()).rollup[0]!;
 await pg`INSERT INTO stream_viewer_snapshot VALUES(${id}::uuid,${before.last_at}::timestamptz+interval '30 seconds',100)`;
 await run();const after=(await state()).rollup[0]!;expect(after).toMatchObject({sample_count:5,viewer_sum:'320',max_at:before.max_at,last_viewers:100});
 await run();expect((await state()).rollup[0]).toEqual(after);
});
test('bounded selection never removes a partly selected bucket',async()=>{
 await seed([1,2,3,4]);await seed([10,20,30,40],id,45,5);
 expect(await run(id,6)).toMatchObject({rolled:4,buckets:1});expect((await state()).raw).toHaveLength(4);
 expect(await run()).toMatchObject({rolled:4,buckets:1});expect((await state()).rollup).toHaveLength(2);
});
test('a failed summary postcondition restores every raw row and the cursor',async()=>{
 await seed([1,2,3,4]);const before=await state();
 await pg.unsafe(`CREATE FUNCTION ${ns}.break_rollup() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL;END $$;
 CREATE TRIGGER break_rollup BEFORE INSERT ON stream_viewer_rollup FOR EACH ROW EXECUTE FUNCTION ${ns}.break_rollup()`);
 try{await expect(run(null)).rejects.toThrow(/postcondition/);expect(await state()).toEqual(before);expect((await pg`SELECT last_stream_id FROM viewer_retention_state`)[0]!.last_stream_id).toBeNull();}
 finally{await pg.unsafe(`DROP TRIGGER break_rollup ON stream_viewer_rollup;DROP FUNCTION ${ns}.break_rollup()`);}
});
test('state lock serializes competing jobs and busy locks fail closed',async()=>{
 await seed([1,2,3,4]);const before=await state();
 await peer.begin(async tx=>{await tx`SELECT * FROM viewer_retention_state FOR UPDATE`;await expect(run()).rejects.toMatchObject({code:'55P03'});});
 expect(await state()).toEqual(before);expect(await run()).toMatchObject({rolled:4});
});
test('cursor advances over sparse streams and resumes/reset without starvation',async()=>{
 await seed([1]);await seed([1,2,3,4],other);
 expect(await run(null)).toMatchObject({streamId:id,rolled:0});expect(await run(null)).toMatchObject({streamId:other,rolled:4});
 expect(await run(null)).toEqual({state:'cycle_complete'});expect(await run(null)).toMatchObject({streamId:id});
});
test('migration defaults disabled, replay never resets enablement or cursor',async()=>{
 await pg`UPDATE viewer_retention_state SET enabled=false`;await seed([1,2,3,4]);expect(await run()).toMatchObject({state:'ok',rolled:0});
 await pg`UPDATE viewer_retention_state SET enabled=true,last_stream_id=${id}::uuid`;await pg.unsafe(migration);
 expect((await pg`SELECT * FROM viewer_retention_state`)[0]).toMatchObject({enabled:true,last_stream_id:id});
});
test('180-day expiry applies to raw and complete summary buckets within shared bound',async()=>{
 await seed([1,2,3,4]);await run();await pg`UPDATE stream_viewer_rollup SET bucket_start=bucket_start-interval '150 days',first_at=first_at-interval '150 days',last_at=last_at-interval '150 days',min_at=min_at-interval '150 days',max_at=max_at-interval '150 days'`;
 await seed([1,2,3],id,181);expect(await run(id,2)).toMatchObject({expiredRaw:2,expiredRollups:0});expect(await run()).toMatchObject({expiredRaw:1,expiredRollups:1});expect(await state()).toEqual({raw:[],rollup:[]});
});
test('invalid bounds are rejected and public roles cannot invoke maintenance',async()=>{
 await expect(pg.unsafe(`SELECT ${ns}.maintain_viewer_snapshots(NULL,180,NULL)`)).rejects.toThrow(/bound/);
 for(const limit of [0,6001])await expect(run(id,limit)).rejects.toThrow(/bound/);
 for(const role of ['anon','authenticated','service_role']) {
  await pg.unsafe(`SET ROLE ${role}`);try{await expect(run()).rejects.toThrow(/permission denied/);}finally{await pg.unsafe('RESET ROLE');}
 }
});

test('disabled conversion still expires raw and summaries in either kill-switch configuration',async()=>{
 for(const dbEnabled of [false,true]) {
  await pg`TRUNCATE stream_viewer_snapshot,stream_viewer_rollup`;
  await pg`UPDATE viewer_retention_state SET enabled=true`;
  await seed([1,2,3,4]);await run();
  await pg`UPDATE stream_viewer_rollup SET bucket_start=bucket_start-interval '150 days',first_at=first_at-interval '150 days',last_at=last_at-interval '150 days',min_at=min_at-interval '150 days',max_at=max_at-interval '150 days'`;
  await seed([1,2],id,181);await seed([1,2,3,4],other);
  await pg`UPDATE viewer_retention_state SET enabled=${dbEnabled}`;
  const receipts=await pg.unsafe(`SELECT ${ns}.maintain_viewer_snapshots(6000,180,$1::uuid,$2) AS receipt`,[id,!dbEnabled]);
  expect(receipts[0]!.receipt).toMatchObject({expiredRaw:2,expiredRollups:1,rolled:0});
  await pg.unsafe(`SELECT ${ns}.maintain_viewer_snapshots(6000,180,$1::uuid,$2)`,[other,!dbEnabled]);
  expect((await state()).raw).toHaveLength(4);expect((await state()).rollup).toHaveLength(0);
 }
});
test('within-stream cursor advances through 6000 sparse buckets to a dense suffix',async()=>{
 await pg`INSERT INTO stream_viewer_snapshot SELECT ${id}::uuid,
 date_bin(interval '5 minutes',now()-interval '80 days','2000-01-01'::timestamptz)+n*interval '5 minutes',1 FROM generate_series(0,5999)n`;
 await pg`INSERT INTO stream_viewer_snapshot SELECT ${id}::uuid,
 date_bin(interval '5 minutes',now()-interval '80 days','2000-01-01'::timestamptz)+interval '30000 minutes'+n*interval '30 seconds',n FROM generate_series(0,3)n`;
 expect(await run(null)).toMatchObject({rolled:0});expect(await run(null)).toMatchObject({rolled:4,buckets:1});
 expect((await state()).raw).toHaveLength(6000);
 expect(await run(null)).toEqual({state:'cycle_complete'});
 expect(await run(null)).toMatchObject({rolled:0});expect(await run(null)).toMatchObject({rolled:0});
 expect((await state()).rollup).toHaveLength(1);
});
