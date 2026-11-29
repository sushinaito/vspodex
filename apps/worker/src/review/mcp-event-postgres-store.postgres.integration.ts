import {expect} from 'vitest';
import {createHash,randomUUID} from 'node:crypto';
import {createPostgresReviewerEventStore} from './mcp-event-postgres-store';
import type {ReviewerControlQuery,PostgresReviewerPrivateStore} from './postgres-store';
import type {McpOAuthSession} from './mcp-oauth';
import type {ReviewerEventSource} from './mcp-reviewer-events';

/** Create synthetic catalog ONLY in parent-owned disposable cluster, before0121. */
export async function prepareEventAuthFixture(admin:ReviewerControlQuery){
  await admin(`DO $roles$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='supabase_auth_admin') THEN CREATE ROLE supabase_auth_admin NOLOGIN;END IF;END $roles$;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),banned_until timestamptz,deleted_at timestamptz,role varchar(255));
    CREATE TABLE auth.oauth_clients(id uuid PRIMARY KEY,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),deleted_at timestamptz);
    CREATE TABLE auth.oauth_consents(id uuid PRIMARY KEY,user_id uuid,client_id uuid,scopes text,revoked_at timestamptz,UNIQUE(user_id,client_id));
    CREATE TYPE auth.oauth_authorization_status AS ENUM('pending','approved','denied','expired');
    CREATE TABLE auth.oauth_authorizations(id uuid PRIMARY KEY,authorization_id text UNIQUE NOT NULL,client_id uuid,user_id uuid,redirect_uri text,scope text,resource text,status auth.oauth_authorization_status DEFAULT 'pending',created_at timestamptz DEFAULT now(),expires_at timestamptz DEFAULT now()+interval '3 minutes',approved_at timestamptz);
    CREATE FUNCTION auth.uid()RETURNS uuid LANGUAGE sql STABLE AS $uid$ SELECT (current_setting('request.jwt.claims',true)::jsonb->>'sub')::uuid $uid$;
    CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),oauth_client_id uuid,not_after timestamptz,scopes text);
    -- Shape only this disposable fixture like managed Auth. The existing
    -- postgres bootstrap stays SUPER; this is not the non-SUPER installer proof.
    ALTER SCHEMA auth OWNER TO supabase_auth_admin;
    ALTER TABLE auth.users OWNER TO supabase_auth_admin;
    ALTER TABLE auth.sessions OWNER TO supabase_auth_admin;
    ALTER TABLE auth.oauth_clients OWNER TO supabase_auth_admin;
    ALTER TABLE auth.oauth_consents OWNER TO supabase_auth_admin;
    ALTER TABLE auth.oauth_authorizations OWNER TO supabase_auth_admin;
    ALTER TABLE auth.users ENABLE ROW LEVEL SECURITY;
    ALTER TABLE auth.sessions ENABLE ROW LEVEL SECURITY;`);
}

/** Called once inside the existing owned verified-TLS fixture. No URL, pool,
 * process, timer, hosted connection or shared-role setup exists in this helper.
 * Parent installs0121/0122 by explicit admin seam before invocation. */
export async function verifyEventPostgresPersistence(fixture:{admin:ReviewerControlQuery;scheduled:PostgresReviewerPrivateStore;batch:PostgresReviewerPrivateStore;reapply:()=>Promise<void>}){
  let assertions=0;const check=((value:unknown)=>{assertions++;return expect(value);}) as typeof expect;
  const {admin}=fixture,scheduled=createPostgresReviewerEventStore({role:'scheduled',store:fixture.scheduled,keyId:'owned-fixture-key',encryptionKey:Buffer.alloc(32,9)}),batch=createPostgresReviewerEventStore({role:'batch',store:fixture.batch,keyId:'owned-fixture-key',encryptionKey:Buffer.alloc(32,8)});
  let reserved:string|undefined;
  try{reserved=await scheduled.reserveControl({role:'scheduled',kind:'metadata',maximumResponseBytes:32768});}catch(error){
    // Local synthetic diagnostics only: no URL/secret/key/token/body/Auth rows.
    const input=JSON.stringify({role:'scheduled',kind:'metadata',maximumResponseBytes:32768,reservationId:randomUUID()});
    console.error('owned control SQL diagnostic',JSON.stringify(await fixture.scheduled.controlTransaction(q=>q("SELECT session_user login,review_mcp_events.call('control_reserve',$1::text::jsonb) value,ARRAY(SELECT jsonb_object_keys($1::text::jsonb)) input_keys",[input]))));
    console.error('owned control state diagnostic',JSON.stringify(await admin("SELECT role_name,control_attempts,control_bytes,operation_attempts,budget_day FROM review_mcp_events.role_state")));
    throw error;
  }
  check(reserved).toMatch(/^[0-9a-f-]{36}$/);
  const stats=async()=>await admin("SELECT role_name,control_attempts,control_bytes,operation_attempts,version::integer version,budget_day,last_clock FROM review_mcp_events.role_state ORDER BY role_name");
  check((await stats()).find(r=>r.role_name==='grok_second_pass')).toMatchObject({control_attempts:1,control_bytes:32768});
  check(await scheduled.completeControl({role:'scheduled',reservationId:reserved!,responseBytes:1024})).toBe(true);
  check(await scheduled.completeControl({role:'scheduled',reservationId:reserved!,responseBytes:0})).toBe(false);
  check((await stats()).find(r=>r.role_name==='grok_second_pass')).toMatchObject({control_attempts:1,control_bytes:1024});
  await check(batch.completeControl({role:'batch',reservationId:reserved!,responseBytes:0})).resolves.toBe(false);
  const before=await stats();await fixture.reapply();check(await stats()).toEqual(before);
  check((await admin("SELECT has_schema_privilege('anon','review_mcp_events','USAGE') anon,has_function_privilege('authenticated','review_mcp_events.call(text,jsonb)','EXECUTE') authenticated"))[0]).toMatchObject({anon:false,authenticated:false});
  await check(fixture.scheduled.controlTransaction(q=>q('SELECT * FROM review_mcp_events.role_state'))).rejects.toThrow();
  // Exact last-byte reservation contention on the same restricted max1 pool:
  // serialization is intentional; the second reservation cannot borrow bytes.
  await admin("UPDATE review_mcp_events.role_state SET control_bytes=1015808 WHERE role_name='grok_second_pass'");
  const last=await Promise.all([scheduled.reserveControl({role:'scheduled',kind:'event',maximumResponseBytes:32768}),scheduled.reserveControl({role:'scheduled',kind:'event',maximumResponseBytes:32768})]);check(last.filter(Boolean)).toHaveLength(1);check((await stats()).find(r=>r.role_name==='grok_second_pass')!.control_bytes).toBe(1048576);
  const retry=createPostgresReviewerEventStore({role:'scheduled',store:fixture.scheduled,keyId:'owned-fixture-key',encryptionKey:Buffer.alloc(32,9)});check(await retry.reserveControl({role:'scheduled',kind:'metadata',maximumResponseBytes:32768})).toBeUndefined();
  await admin("UPDATE review_mcp_events.role_state SET control_bytes=0,control_attempts=255 WHERE role_name='grok_second_pass'");
  check(await scheduled.reserveControl({role:'scheduled',kind:'metadata',maximumResponseBytes:32768})).toBeDefined();check(await scheduled.reserveControl({role:'scheduled',kind:'metadata',maximumResponseBytes:32768})).toBeUndefined();
  await admin("UPDATE review_mcp_events.role_state SET operation_attempts=2048 WHERE role_name='cursor_batch_reviewer'");await check(batch.readSubscription('batch')).rejects.toThrow('Event persistence unavailable');
  // Admin manipulations are confined to this owned disposable fixture. They are
  // not exposed reset functions or production clock overrides.
  await admin("UPDATE review_mcp_events.role_state SET last_clock=clock_timestamp()+interval '1 hour' WHERE role_name='grok_second_pass'");check(await scheduled.reserveControl({role:'scheduled',kind:'metadata',maximumResponseBytes:32768})).toBeUndefined();
  await admin("UPDATE review_mcp_events.role_state SET last_clock=clock_timestamp()-interval '2 days',budget_day=(clock_timestamp() AT TIME ZONE 'UTC')::date-1 WHERE role_name='grok_second_pass'");check(await scheduled.reserveControl({role:'scheduled',kind:'metadata',maximumResponseBytes:32768})).toBeDefined();check((await stats()).find(r=>r.role_name==='grok_second_pass')!.control_attempts).toBe(1);
  check((await admin("SELECT has_function_privilege('grok_second_pass','review_mcp_events.reservation_clock()','EXECUTE') allowed"))[0]!.allowed).toBe(false);
  const subject='11111111-1111-4111-8111-111111111111',batchClient='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',scheduledClient='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',sessionId='cccccccc-cccc-4ccc-8ccc-cccccccccccc',consentId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const audience='https://review.example.test/mcp/batch',scheduledAudience='https://review.example.test/mcp/scheduled';
  await admin("INSERT INTO auth.users(id,role)VALUES($1,'authenticated')",[subject]);
  await admin('INSERT INTO auth.oauth_clients(id)VALUES($1),($2)',[batchClient,scheduledClient]);
  await admin("INSERT INTO auth.oauth_consents(id,user_id,client_id,scopes)VALUES($1,$2,$3,'openid profile')",[consentId,subject,batchClient]);
  await admin("INSERT INTO auth.sessions(id,user_id,oauth_client_id,not_after,scopes)VALUES($1,$2,$3,clock_timestamp()+interval '1 day','openid profile')",[sessionId,subject,batchClient]);
  await admin("INSERT INTO review_mcp_auth.bindings(role_name,subject_id,client_id,audience,token_role,callback_uri,dedicated_principal_verified,enabled)VALUES('cursor_batch_reviewer',$1,$2,$4,'review_mcp_batch_auth','https://chatgpt.example.test/callback/batch',true,true),('grok_second_pass',$1,$3,$5,'review_mcp_scheduled_auth','https://chatgpt.example.test/callback/scheduled',true,true)",[subject,batchClient,scheduledClient,audience,scheduledAudience]);
  const seconds=Math.floor(Date.now()/1000),session:McpOAuthSession={subject,clientId:batchClient,audience,sessionId,issuedAt:seconds-1,expiresAt:seconds+3599},source:ReviewerEventSource={commit:'a'.repeat(40),runtimeManifestSha256:'b'.repeat(64),bootstrapSha256:'c'.repeat(64)},identity={subject,clientId:batchClient,audience};
  await admin("UPDATE review_mcp_events.role_state SET operation_attempts=0,last_clock='-infinity',verification_attempts=0,last_verification=NULL WHERE role_name='cursor_batch_reviewer'");
  // Deterministic SQL clock is owner-only and replaced solely in this owned
  // fixture. Auth checks still use actual issuer/server time and real catalog.
  let clock=Math.floor(Date.now()/1800000)*1800000+60000;
  const setClock=async()=>{await admin("CREATE OR REPLACE FUNCTION review_mcp_events.reservation_clock() RETURNS timestamptz LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS 'SELECT to_timestamp("+(clock/1000)+")'");};
  const actualClock=async()=>await admin("CREATE OR REPLACE FUNCTION review_mcp_events.reservation_clock() RETURNS timestamptz LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS 'SELECT clock_timestamp()'");
  try{
    await setClock();
    // Separate0121 regression: identical locked native Auth values must yield
    // identical generations across actual restricted session timezones.
    const zones=['UTC','Asia/Tokyo','Asia/Kolkata'] as const;
    const authInZone=async(zone:typeof zones[number])=>fixture.batch.controlTransaction(async q=>{
      await q("SET LOCAL TIME ZONE '"+zone+"'");
      check((await q("SELECT current_setting('TimeZone') zone,session_user actor"))[0]).toMatchObject({zone,actor:'cursor_batch_reviewer'});
      const value=(await q('SELECT review_mcp_auth.authorize($1::uuid,$2::uuid,$3::text,$4::uuid) value',[subject,batchClient,audience,sessionId]))[0]!.value as {active:boolean;revision?:string};
      return {zone,...value};
    });
    const allZoneAuth=async()=>{const values=[];for(const zone of zones)values.push(await authInZone(zone));return values;};
    await admin("UPDATE auth.oauth_clients SET updated_at=clock_timestamp()-interval '1 day'+interval '123456 microseconds' WHERE id=$1",[batchClient]);
    await admin("UPDATE auth.users SET banned_until=clock_timestamp()-interval '2 days'+interval '234567 microseconds' WHERE id=$1",[subject]);
    const unchanged=await allZoneAuth();let crossZoneAssert=false;
    try{crossZoneAssert=await fixture.batch.controlTransaction(async q=>{
      await q("SET LOCAL TIME ZONE 'UTC'");
      return (await q('SELECT review_mcp_auth.assert_authorized($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text) revision',[subject,batchClient,audience,sessionId,unchanged[1]!.revision]))[0]!.revision===unchanged[1]!.revision;
    });}catch{crossZoneAssert=false;}
    console.info('owned Auth revision timezone cases',JSON.stringify({unchanged,crossZoneAssert}));
    for(const value of unchanged){check(value.active).toBe(true);check(value.revision).toMatch(/^[0-9a-f]{32}$/);}
    check(new Set(unchanged.map(value=>value.revision)).size).toBe(1);check(crossZoneAssert).toBe(true);
    await admin("UPDATE auth.sessions SET not_after=not_after+interval '1 microsecond' WHERE id=$1",[sessionId]);
    const changed=await allZoneAuth();for(const value of changed){check(value.active).toBe(true);check(value.revision).not.toBe(unchanged[0]!.revision);}
    check(new Set(changed.map(value=>value.revision)).size).toBe(1);
    await admin('UPDATE auth.oauth_consents SET revoked_at=clock_timestamp() WHERE id=$1',[consentId]);
    for(const value of await allZoneAuth())check(value).toEqual({zone:value.zone,active:false});
    await admin('UPDATE auth.oauth_consents SET revoked_at=NULL WHERE id=$1',[consentId]);
    await admin('UPDATE auth.users SET banned_until=NULL WHERE id=$1',[subject]);
    const auth=await batch.authorize(session);check(auth.active).toBe(true);if(!auth.active)throw new Error('Owned fixture authorization missing');
    const callback='https://public-callback.example/opaque',secret='whsec_'+Buffer.alloc(32,7).toString('base64'),id='review_sub_'+createHash('sha256').update('owned-fixture-id').digest('hex');
    const candidate={role:'batch' as const,id,identity,session,source,authorizationRevision:auth.revision,callback,secretDigest:createHash('sha256').update(secret).digest('hex'),ttlMs:86400000,now:clock};
    const reservation=await batch.beginVerification(candidate);check(reservation.status).toBe('reserved');if(reservation.status!=='reserved')throw new Error('Owned fixture reservation missing');
    // First clock read admits the verification, but Auth/CAS must sample again
    // after its locks and reject a30s expiry crossed within the transaction.
    await admin('CREATE SEQUENCE review_mcp_events.fixture_clock_reads START 1');await admin('ALTER SEQUENCE review_mcp_events.fixture_clock_reads OWNER TO review_mcp_events_owner');
    await admin("CREATE OR REPLACE FUNCTION review_mcp_events.reservation_clock() RETURNS timestamptz LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $clock$ SELECT to_timestamp("+(clock/1000)+")+CASE WHEN nextval('review_mcp_events.fixture_clock_reads')>1 THEN interval '31 seconds' ELSE interval '0' END $clock$");
    try{check(await batch.commitSubscription({...candidate,reservationId:reservation.reservationId,expectedVersion:reservation.expectedVersion,secret,expiresAt:reservation.reservedAt+86400000})).toMatchObject({status:'denied'});}finally{await setClock();await admin('DROP SEQUENCE review_mcp_events.fixture_clock_reads');}
    // Admin deliberately resets this owned fixture's simulated clock guard
    // solely to continue an independent positive CAS/crypto case; production
    // has no reset function or permission to move the clock back.
    await admin("UPDATE review_mcp_events.role_state SET last_clock='-infinity' WHERE role_name='cursor_batch_reviewer'");
    const committed=await batch.commitSubscription({...candidate,reservationId:reservation.reservationId,expectedVersion:reservation.expectedVersion,secret,expiresAt:reservation.reservedAt+86400000});check(committed.status).toBe('committed');if(committed.status!=='committed')throw new Error('Owned fixture commit missing');check(await batch.readSubscription('batch')).toMatchObject({callback,secret,session,source});
    const atRest=JSON.stringify(await admin("SELECT subscription,pending_verification FROM review_mcp_events.role_state WHERE role_name='cursor_batch_reviewer'"));check(atRest).not.toContain(callback);check(atRest).not.toContain(secret);check(atRest).not.toContain('access_token');
    check(await batch.beginVerification(candidate)).toMatchObject({status:'denied',reason:'limit'});
    await fixture.reapply();await setClock();check(await batch.readSubscription('batch')).toMatchObject({callback,secret});
    const delivery=()=>{const slot=new Date(Math.floor(clock/1800000)*1800000).toISOString(),event={eventId:'review_evt_'+createHash('sha256').update(id+slot).digest('hex'),name:'review.pickup_slot',timestamp:slot,data:{role:'batch',slot,source_commit:source.commit,runtime_manifest_sha256:source.runtimeManifestSha256,bootstrap_sha256:source.bootstrapSha256},cursor:null};return {role:'batch' as const,id,identity,session,source,authorizationRevision:auth.revision,version:committed.subscription.version,slot,event,now:clock};};
    // R10 finding3: real restricted transactions must use UTC for both halves
    // of a batch slot, even when the session timezone has a30-minute offset.
    // Only this owned fixture resets synthetic outbox/clock state between cases.
    const timezoneCases:{zone:string;utcMinute:number;status:string;storedSlot:string|null}[]=[],originalClock=clock;
    try{
      for(const zone of ['UTC','Asia/Tokyo','Asia/Kolkata'] as const){
        const zonedStore:PostgresReviewerPrivateStore={...fixture.batch,controlTransaction:<T>(work:(query:ReviewerControlQuery)=>Promise<T>)=>fixture.batch.controlTransaction(async q=>{
          await q("SET LOCAL TIME ZONE '"+zone+"'");
          check((await q("SELECT current_setting('TimeZone') zone,session_user actor"))[0]).toMatchObject({zone,actor:'cursor_batch_reviewer'});
          return work(q);
        })};
        const zonedBatch=createPostgresReviewerEventStore({role:'batch',store:zonedStore,keyId:'owned-fixture-key',encryptionKey:Buffer.alloc(32,8)});
        for(const utcMinute of [1,31]){
          clock=Math.floor(originalClock/3600000)*3600000+utcMinute*60000;await setClock();
          await admin("DELETE FROM review_mcp_events.outbox WHERE role_name='cursor_batch_reviewer';UPDATE review_mcp_events.role_state SET last_clock='-infinity' WHERE role_name='cursor_batch_reviewer'");
          const input=delivery(),reservation=await zonedBatch.reserveDelivery(input);
          const outbox=await admin("SELECT to_char(slot AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') slot,event_wire FROM review_mcp_events.outbox WHERE role_name='cursor_batch_reviewer'");
          if(reservation.status==='reserved')check(outbox[0]!.event_wire).toBe(JSON.stringify(input.event));
          timezoneCases.push({zone,utcMinute,status:reservation.status,storedSlot:outbox.length?outbox[0]!.slot as string:null});
        }
      }
      console.info('owned event timezone cases',JSON.stringify(timezoneCases));
      check(timezoneCases).toEqual(['UTC','Asia/Tokyo','Asia/Kolkata'].flatMap(zone=>[1,31].map(utcMinute=>({zone,utcMinute,status:'reserved',storedSlot:new Date(Math.floor(originalClock/3600000)*3600000+(utcMinute===31?1800000:0)).toISOString()}))));
    }finally{
      clock=originalClock;await setClock();
      await admin("DELETE FROM review_mcp_events.outbox WHERE role_name='cursor_batch_reviewer';UPDATE review_mcp_events.role_state SET last_clock='-infinity' WHERE role_name='cursor_batch_reviewer'");
    }
    let input=delivery();let reservedEvent=await batch.reserveDelivery(input);check(reservedEvent.status).toBe('reserved');if(reservedEvent.status!=='reserved')throw new Error('Owned event reservation missing');
    check((await admin("SELECT event_wire FROM review_mcp_events.outbox WHERE role_name='cursor_batch_reviewer'"))[0]!.event_wire).toBe(JSON.stringify(input.event));
    await admin('CREATE SEQUENCE review_mcp_events.fixture_clock_reads START 1');await admin('ALTER SEQUENCE review_mcp_events.fixture_clock_reads OWNER TO review_mcp_events_owner');
    await admin("CREATE OR REPLACE FUNCTION review_mcp_events.reservation_clock() RETURNS timestamptz LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $clock$ SELECT to_timestamp("+(clock/1000)+")+CASE WHEN nextval('review_mcp_events.fixture_clock_reads')>1 THEN interval '5 minutes' ELSE interval '0' END $clock$");
    try{check(await batch.confirmDelivery({...input,reservationId:reservedEvent.reservationId})).toBe(false);}finally{await setClock();await admin('DROP SEQUENCE review_mcp_events.fixture_clock_reads');await admin("UPDATE review_mcp_events.role_state SET last_clock='-infinity' WHERE role_name='cursor_batch_reviewer'");}
    check(await batch.confirmDelivery({...input,reservationId:reservedEvent.reservationId})).toBe(true);
    check(await batch.completeDelivery({role:'batch',reservationId:reservedEvent.reservationId,slot:input.slot,eventId:input.event.eventId,version:input.version,now:clock,outcome:'retryable',receipt:{status:'failed',reason:'timeout',attempted:true,body_bytes:640,response_bytes:0,retry:false}})).toBe(false);
    for(const reason of ['response_limit','transport_failed'] as const)check(await batch.completeDelivery({role:'batch',reservationId:reservedEvent.reservationId,slot:input.slot,eventId:input.event.eventId,version:input.version,now:clock,outcome:'retryable',receipt:{status:'failed',reason,attempted:true,http_status:504,body_bytes:640,response_bytes:0,retry:false}})).toBe(false);
    check(await batch.completeDelivery({role:'batch',reservationId:reservedEvent.reservationId,slot:input.slot,eventId:input.event.eventId,version:input.version,now:clock,outcome:'accepted',receipt:{status:'accepted',reason:'response_limit',attempted:true,http_status:200,body_bytes:640,response_bytes:0,retry:false}})).toBe(false);
    check(await batch.completeDelivery({role:'batch',reservationId:reservedEvent.reservationId,slot:input.slot,eventId:input.event.eventId,version:input.version,now:clock,outcome:'retryable',receipt:{status:'failed',reason:'dns_failed',attempted:false,body_bytes:640,response_bytes:0,retry:false}})).toBe(true);
    check(await batch.reserveDelivery(input)).toMatchObject({status:'denied'});
    for(let attempt=2;attempt<=3;attempt++){
      clock+=30000;await setClock();input=delivery();reservedEvent=await batch.reserveDelivery(input);check(reservedEvent).toMatchObject({status:'reserved',attempt});if(reservedEvent.status!=='reserved')throw new Error('Owned retry reservation missing');check(await batch.confirmDelivery({...input,reservationId:reservedEvent.reservationId})).toBe(true);
      check(await batch.completeDelivery({role:'batch',reservationId:reservedEvent.reservationId,slot:input.slot,eventId:input.event.eventId,version:input.version,now:clock,outcome:attempt===3?'unknown':'retryable',receipt:{status:'failed',reason:attempt===3?'timeout':'http_rejected',attempted:true,http_status:attempt===3?undefined:429,body_bytes:640,response_bytes:0,retry:false}})).toBe(true);
    }
    clock+=30000;await setClock();check(await batch.reserveDelivery(delivery())).toMatchObject({status:'denied'});
    clock=Math.floor(clock/1800000)*1800000+1800000+60000;await setClock();input=delivery();reservedEvent=await batch.reserveDelivery(input);check(reservedEvent.status).toBe('reserved');if(reservedEvent.status!=='reserved')throw new Error('Owned lost-ack reservation missing');check(await batch.confirmDelivery({...input,reservationId:reservedEvent.reservationId})).toBe(true);
    await fixture.reapply();await setClock();check(await batch.reserveDelivery(input)).toMatchObject({status:'denied'});check((await admin("SELECT state FROM review_mcp_events.outbox WHERE event_id=$1",[input.event.eventId]))[0]!.state).toBe('dispatching');
    clock+=1800000;await setClock();input=delivery();reservedEvent=await batch.reserveDelivery(input);check(reservedEvent.status).toBe('reserved');if(reservedEvent.status!=='reserved')throw new Error('Owned revocation reservation missing');
    await admin("UPDATE auth.oauth_consents SET revoked_at=clock_timestamp() WHERE id=$1",[consentId]);check(await batch.authorize(session)).toEqual({active:false});check(await batch.confirmDelivery({...input,reservationId:reservedEvent.reservationId})).toBe(false);
    check(await batch.completeDelivery({role:'batch',reservationId:reservedEvent.reservationId,slot:input.slot,eventId:input.event.eventId,version:input.version,now:clock,outcome:'blocked'})).toBe(true);
    await admin("UPDATE auth.oauth_consents SET revoked_at=NULL WHERE id=$1",[consentId]);await admin("UPDATE review_mcp_auth.bindings SET enabled=false WHERE role_name='cursor_batch_reviewer';UPDATE review_mcp_auth.bindings SET enabled=true WHERE role_name='cursor_batch_reviewer'");const fresh=await batch.authorize(session);check(fresh.active).toBe(true);if(!fresh.active)throw new Error('Owned refreshed authority missing');check(fresh.revision).not.toBe(auth.revision);
    clock+=1800000;await setClock();input=delivery();reservedEvent=await batch.reserveDelivery(input);check(reservedEvent.status).toBe('reserved');if(reservedEvent.status!=='reserved')throw new Error('Owned revision reservation missing');check(await batch.confirmDelivery({...input,reservationId:reservedEvent.reservationId})).toBe(false);
    const renewalSession={...session,issuedAt:Math.floor(clock/1000)-1,expiresAt:Math.floor(clock/1000)+3599};const renewal={...candidate,session:renewalSession,authorizationRevision:fresh.revision,now:clock};const verify=await batch.beginVerification(renewal);check(verify.status).toBe('reserved');if(verify.status!=='reserved')throw new Error('Owned renewed verification missing');await admin('DELETE FROM auth.sessions WHERE id=$1',[sessionId]);check(await batch.commitSubscription({...renewal,reservationId:verify.reservationId,expectedVersion:verify.expectedVersion,secret,expiresAt:verify.reservedAt+86400000})).toMatchObject({status:'denied'});check((await batch.readSubscription('batch'))!.authorizationRevision).toBe(auth.revision);
    const version=(await batch.readSubscription('batch'))!.version;check(await batch.removeSubscription({role:'batch',id,identity,now:clock})).toBe(true);check(await batch.readSubscription('batch')).toBeNull();check((await admin("SELECT version::integer version,verification_attempts FROM review_mcp_events.role_state WHERE role_name='cursor_batch_reviewer'"))[0]).toMatchObject({version:version+1,verification_attempts:2});
    await admin('ALTER ROLE review_mcp_events_owner INHERIT');try{await check(fixture.reapply()).rejects.toThrow();}finally{await admin('ALTER ROLE review_mcp_events_owner NOINHERIT');await fixture.reapply();}
    return {assertions,authCiphertextAndOutbox:'passed',clock:'owner-only simulated slot clock; real PostgreSQL/Auth/CAS/TLS, no live callback'};
  }finally{await actualClock();await admin("UPDATE review_mcp_events.role_state SET last_clock='-infinity' WHERE role_name='cursor_batch_reviewer'");}
}
