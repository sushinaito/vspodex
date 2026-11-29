#!/usr/bin/env node
// Node >=22.14; no package install/model/API calls.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createDiscoveryService} from './discovery.mjs';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id=x=>{if(typeof x!=='string'||!uuid.test(x))throw Error('invalid_uuid');return x.toLowerCase();};
export function prepare(request,databaseUrl) {
  if(!['batch','scheduled'].includes(request.mode))throw Error('invalid_mode');
  const stream=id(request.stream_id),run=id(request.run_id);
  const suspects=request.suspects??[];
  if(!Array.isArray(suspects)||suspects.length>2)throw Error('invalid_suspects');
  const role=request.mode==='batch'?'cursor_batch_reviewer':'grok_second_pass';
  const batch=request.mode==='batch'?id(request.batch_id):null;
  const owner=request.mode==='batch'?id(request.owner_id):null;
  if(batch&&run!==owner)throw Error('run_must_be_owner');
  if(!batch&&(request.batch_id||request.owner_id))throw Error('unexpected_batch');
  const url=new URL(databaseUrl);
  const user=decodeURIComponent(url.username);
  if(!['postgres:','postgresql:'].includes(url.protocol)||!url.hostname||user.split('.')[0]!==role||url.pathname.length<2)throw Error('invalid_connection');
  const env={...process.env,PGHOST:url.hostname,PGPORT:url.port||'5432',PGUSER:user,
    PGPASSWORD:decodeURIComponent(url.password),PGDATABASE:decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE:'require',PGCONNECT_TIMEOUT:'5',PGOPTIONS:''};
  // An empty service still asks libpq to load a named profile and fails.
  // Omit it entirely so inherited service files cannot override these fields.
  delete env.PGSERVICE;
  const args=['-X','-q','-A','-t','-v','ON_ERROR_STOP=1','-v','stream_id='+stream,
    '-v','suspects={'+suspects.map(id).join(',')+'}','-v','expected_role='+role,
    '-v','batch_id='+ (batch??''),'-v','owner_id='+(owner??'')];
  const guard="SELECT 1/CASE WHEN current_user=:'expected_role' AND session_user=:'expected_role' THEN 1 ELSE 0 END AS role_guard \\gset\n";
  return {stream,run,suspects:suspects.map(id),env,args,guard};
}
export async function execute(request,databaseUrl,{query,claim}={}) {
  const prepared=prepare(request,databaseUrl);
  const {stream,run,suspects,args,env,guard}=prepared;
  // One host per run, including failed attempts. Never reuse local evidence
  // across invocations/runs; the global SQL reservation supplies the daily cap.
  (claim??(key=>{mkdirSync('/tmp/tsukimi-cursor-evidence',{recursive:true,mode:0o700});
    writeFileSync('/tmp/tsukimi-cursor-evidence/'+key+'.lock','reserved',{flag:'wx',mode:0o600});}))(run);
  const sql=query??(statement=>{
    const result=spawnSync('psql',args,{env,input:guard+statement,encoding:'utf8',timeout:10000,maxBuffer:32000});
    if(result.error||result.status!==0)throw Error('database_unavailable');
    return result.stdout.trim();
  });
  const disposition=await sql("SELECT public.reserve_cursor_reverse_evidence(:'stream_id'::uuid,nullif(:'batch_id','')::uuid,nullif(:'owner_id','')::uuid);\n");
  if(disposition==='out_of_scope'||disposition==='lookup_budget_denied')return {status:disposition,complete:false,candidates:[]};
  if(disposition!=='admitted')throw Error('invalid_reservation_disposition');
  const discovery=createDiscoveryService({
    // The fixed reservation above is already committed. Cached mode makes no
    // provider calls and this closure cannot allocate a second allowance.
    reserve:async kind=>kind==='lookup',
    read:async()=>JSON.parse(await sql(readFileSync(new URL('./reverse-cache.sql',import.meta.url),'utf8'))||'null'),
    identities:async()=>[],
  });
  return discovery({stream_id:stream,suspects,mode:'cached'});
}
if(process.argv[1]===fileURLToPath(import.meta.url)) {
  try {
    const raw=readFileSync(0,'utf8');if(Buffer.byteLength(raw)>4096)throw Error('input_too_large');
    console.log(JSON.stringify(await execute(JSON.parse(raw),process.env.DATABASE_URL??'')));
  } catch(error) {
    // Never echo SQL, URLs, provider text, environment, stderr or raw exceptions.
    console.log(JSON.stringify({status:error?.code==='EEXIST'?'run_budget_exhausted':'capability_or_input_error',complete:false,candidates:[]}));
    process.exitCode=1;
  }
}
