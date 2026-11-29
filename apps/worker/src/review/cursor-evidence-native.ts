import {mkdirSync,writeFileSync} from 'node:fs';
import {createD1CursorEvidenceReservation,createD1DiscoveryReaders,validateCursorEvidenceScope,type CursorEvidenceRole} from '@tsukimi/db/d1';
import {createDiscoveryService} from './discovery';

interface Request {stream_id:string;run_id:string;batch_id?:string|null;owner_id?:string|null;suspects?:string[]}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const denied=(status:string)=>({status,complete:false,candidates:[]});
function claimLocalRun(run:string,kind:'discovery'|'party'='discovery') {
  // Preserve the existing pinned helper's local attempt fence, including errors.
  // This is not a replacement for the shared atomic daily budget.
  mkdirSync('/tmp/tsukimi-cursor-evidence',{recursive:true,mode:0o700});
  writeFileSync('/tmp/tsukimi-cursor-evidence/'+run+(kind==='party'?'.party':'')+'.lock','reserved',{flag:'wx',mode:0o600});
}
interface PartyRequest {stream_id:string;external_id:string;peer_id:string;run_id:string;batch_id?:string|null;owner_id?:string|null}
/** One fresh exact-pair read within the existing review invocation. Its local
 * attempt fence is separate from discovery, persists across store construction,
 * and is retained on every denial or unknown outcome. No provider authority. */
export function createNativePartyRecheck(
  binding:Parameters<typeof createD1DiscoveryReaders>[0],
  options:{role:CursorEvidenceRole;claim?:(run:string)=>void},
) {
  if(!['cursor_batch_reviewer','grok_second_pass'].includes(options.role))throw new Error('Unsupported party reviewer role');
  const reader=createD1DiscoveryReaders(binding);
  return async(input:PartyRequest)=>{
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['stream_id','external_id','peer_id','run_id','batch_id','owner_id'].includes(k))||
      [input.external_id,input.peer_id,input.run_id].some(id=>typeof id!=='string'||!uuid.test(id))||
      (options.role==='cursor_batch_reviewer'&&input.run_id!==input.owner_id))throw new Error('Invalid party recheck request');
    validateCursorEvidenceScope({stream_id:input.stream_id,batch_id:input.batch_id,owner_id:input.owner_id},options.role);
    try{if(options.claim)options.claim(input.run_id);else claimLocalRun(input.run_id,'party');}
    catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')return denied('run_budget_exhausted');throw error;}
    return reader.peer(input.stream_id,input.external_id,input.peer_id,undefined,
      options.role==='cursor_batch_reviewer'?{batch_id:input.batch_id!,owner_id:input.owner_id!}:undefined);
  };
}
export function createNativeCursorEvidence(
  binding:Parameters<typeof createD1CursorEvidenceReservation>[0],
  options:{role:CursorEvidenceRole;claim?:(run:string)=>void;now?:()=>number},
) {
  const reservation=createD1CursorEvidenceReservation(binding,options.role),reader=createD1DiscoveryReaders(binding);
  return async(input:Request)=>{
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['stream_id','run_id','batch_id','owner_id','suspects'].includes(k))||
      typeof input.run_id!=='string'||!uuid.test(input.run_id)||
      (options.role==='cursor_batch_reviewer'&&input.run_id!==input.owner_id)||
      (input.suspects!==undefined&&(!Array.isArray(input.suspects)||input.suspects.length>2||input.suspects.some(id=>typeof id!=='string'||!uuid.test(id)))))throw new Error('Invalid Cursor evidence request');
    const scope={stream_id:input.stream_id,batch_id:input.batch_id,owner_id:input.owner_id};
    validateCursorEvidenceScope(scope,options.role);
    try{(options.claim??claimLocalRun)(input.run_id);}
    catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')return denied('run_budget_exhausted');throw error;}
    const disposition=await reservation.reserve(scope);
    if(disposition!=='admitted')return denied(disposition);
    // New service each invocation: never reuse evidence or a reservation across
    // runs. It has no provider function or authority to allocate another lookup.
    return createDiscoveryService({read:reader.read,identities:async()=>[],reserve:async kind=>kind==='lookup',now:options.now})({stream_id:input.stream_id,suspects:input.suspects,mode:'cached'});
  };
}
