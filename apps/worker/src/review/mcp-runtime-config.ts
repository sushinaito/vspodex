import {createMcpOAuthVerifier} from './mcp-oauth';
import {createPostgresReviewerEventStore} from './mcp-event-postgres-store';
import {createReviewerEventCoordinator,type ReviewerEventSource} from './mcp-reviewer-events';
import {createReviewerEventTicker} from './mcp-reviewer-event-ticker';
import {NATIVE_MCP_RUNTIME_PIN} from './mcp-runtime-source';
import type {McpIntegration} from './postgres-runtime';

export type NativeMcpIntegrationResult={status:'off'|'invalid';mcp?:never}|{status:'on';mcp:McpIntegration};
const issuer='https://projectrefplaceholdr.supabase.co/auth/v1';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const invalid=():NativeMcpIntegrationResult=>({status:'invalid'});
function origin(value:unknown):value is string{
 if(typeof value!=='string'||value.length>2048)return false;
 try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&!url.search&&!url.hash&&url.pathname==='/'&&url.origin===value;}catch{return false;}
}
function verifiedSource(value:unknown):value is ReviewerEventSource{
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).length!==3)return false;
 const v=value as Record<string,unknown>;return typeof v.commit==='string'&&/^[0-9a-f]{40}$/.test(v.commit)&&v.runtimeManifestSha256===NATIVE_MCP_RUNTIME_PIN&&typeof v.bootstrapSha256==='string'&&/^[0-9a-f]{64}$/.test(v.bootstrapSha256);
}

/** Import/construction are inert. Expliciton supplies fixed private OAuth and
 * local immutable source; events reuse each existing restricted pool. Default
 * off touches no source, credentials, verifier, timer, network or database.
 */
export function createNativeMcpIntegration(environment:Record<string,string|undefined>,sourceFactory:()=>ReviewerEventSource):NativeMcpIntegrationResult{
 const flag=environment.REVIEW_MCP_EVENTS;
 if(flag===undefined||flag===''||flag==='off')return {status:'off'};
 if(flag!=='on')return invalid();
 try{
  const publicOrigin=environment.REVIEW_MCP_ORIGIN,ownerSub=environment.REVIEW_MCP_OWNER_SUB,batchId=environment.REVIEW_MCP_BATCH_CLIENT_ID,scheduledId=environment.REVIEW_MCP_SCHEDULED_CLIENT_ID;
  const keyId=environment.REVIEW_MCP_EVENT_KEY_ID,encoded=environment.REVIEW_MCP_EVENT_KEY;
  if(!origin(publicOrigin)||typeof ownerSub!=='string'||!uuid.test(ownerSub)||typeof batchId!=='string'||!uuid.test(batchId)||
   typeof scheduledId!=='string'||!uuid.test(scheduledId)||batchId===scheduledId||typeof keyId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(keyId)||
   typeof encoded!=='string'||encoded.length!==44||environment.NODE_TLS_REJECT_UNAUTHORIZED==='0'||typeof sourceFactory!=='function')return invalid();
  const key=Buffer.from(encoded,'base64');if(key.length!==32||key.toString('base64')!==encoded||!key.some(byte=>byte!==0))return invalid();
  const loaded=sourceFactory();if(!verifiedSource(loaded))return invalid();const source=Object.freeze({...loaded});
  const verifier=(role:'batch'|'scheduled')=>createMcpOAuthVerifier({issuer,jwksUrl:issuer+'/.well-known/jwks.json',resource:publicOrigin+'/internal/mcp/'+role,
   ownerSub,clientId:role==='batch'?batchId:scheduledId,requiredScopes:[],expectedTokenRole:role==='batch'?'review_mcp_batch_auth':'review_mcp_scheduled_auth'});
  const mcp:McpIntegration={origin:publicOrigin,batch:verifier('batch'),scheduled:verifier('scheduled'),events(role,store){
   if(!['batch','scheduled'].includes(role)||!store||typeof store.controlTransaction!=='function'||typeof store.callWireAuthorized!=='function')throw new Error('Native reviewer events unavailable');
   const control=createPostgresReviewerEventStore({role,store,keyId,encryptionKey:key});
   const identity=Object.freeze({subject:ownerSub,clientId:role==='batch'?batchId:scheduledId,audience:publicOrigin+'/internal/mcp/'+role});
   const coordinator=createReviewerEventCoordinator({role,identity,source,store:control,authorize:session=>control.authorize(session)});
   const ticker=createReviewerEventTicker({role,coordinator,control});
   return Object.freeze({methods:coordinator,control,tick:()=>ticker.tick(),close:async()=>{await Promise.all([ticker.close(),coordinator.close()]);}});
  }};
  return {status:'on',mcp:Object.freeze(mcp)};
 }catch{return invalid();}
}
