import {createReviewerHandler} from './reviewer-http';
import {postgresCursorRequest,postgresScheduledRequest} from './postgres-contracts';
import {createPostgresCursorReviewer,createPostgresScheduledReviewer,type PostgresReviewerOptions,type PostgresReviewerStore,type PostgresReviewerAuthorizedStore} from './postgres-store';
import {createReviewerMcpHandler,type ReviewerMcpVerifier,type ReviewerMcpEventMethods,type ReviewerMcpControlStore} from './mcp-reviewer-http';

type Factory=(url:string,options:PostgresReviewerOptions)=>PostgresReviewerStore;
export interface McpEventIntegration {
  methods:ReviewerMcpEventMethods;control:ReviewerMcpControlStore;
  tick():Promise<unknown>;close():Promise<void>;
}
export interface McpIntegration {
  origin:string;batch:ReviewerMcpVerifier;scheduled:ReviewerMcpVerifier;
  events?:(role:'batch'|'scheduled',store:PostgresReviewerAuthorizedStore)=>McpEventIntegration;
}
function validMcp(config:McpIntegration):boolean{
  try{
    const origin=new URL(config.origin);
    return origin.protocol==='https:'&&!origin.username&&!origin.password&&origin.origin===config.origin&&
      config.batch.protectedMetadata.resource===config.origin+'/internal/mcp/batch'&&
      config.scheduled.protectedMetadata.resource===config.origin+'/internal/mcp/scheduled'&&
      typeof config.batch.verifyBearerSession==='function'&&typeof config.scheduled.verifyBearerSession==='function'&&
      (config.events===undefined||typeof config.events==='function');
  }catch{return false;}
}
function wireStore(store:PostgresReviewerStore):store is PostgresReviewerAuthorizedStore{return typeof (store as Partial<PostgresReviewerAuthorizedStore>).callWireAuthorized==='function';}
const token=(value:string|undefined)=>typeof value==='string'&&/^[\x21-\x7e]{32,512}$/.test(value);
function restricted(value:string|undefined,role:string):value is string {
  try{
    const url=new URL(value??'');
    return ['postgres:','postgresql:'].includes(url.protocol)&&!!url.hostname&&!!url.password&&url.pathname.length>1&&!url.search&&!url.hash&&
      [role,role+'.projectrefplaceholdr'].includes(decodeURIComponent(url.username));
  }catch{return false;}
}

/** Explicit, inert PostgreSQL composition. Both role credentials and distinct
 * tokens are required; the worker DATABASE_URL is never a reviewer fallback.
 * Native D1 composition remains independent and never calls this factory.
 */
export function createPostgresReviewerRuntime(environment:Record<string,string|undefined>=process.env,
  factories:{batch:Factory;scheduled:Factory}={batch:createPostgresCursorReviewer,scheduled:createPostgresScheduledReviewer},
  integrations:{mcp?:McpIntegration}={}) {
  const configured=environment.REVIEW_POSTGRES_WRITES;
  if(configured===undefined||configured===''||configured==='off')return {status:{writes:'off',ready:false},batch:undefined,scheduled:undefined,mcpBatch:undefined,mcpScheduled:undefined,mcpEvents:undefined};
  const batchURL=environment.CURSOR_REVIEW_DATABASE_URL,scheduledURL=environment.SCHEDULED_REVIEW_DATABASE_URL;
  const batchToken=environment.CURSOR_REVIEW_TOKEN,scheduledToken=environment.SCHEDULED_REVIEW_TOKEN;
  const legacyReady=token(batchToken)&&token(scheduledToken)&&batchToken!==scheduledToken;
  const legacySupplied=!!batchToken||!!scheduledToken;
  if(!['on','report-only'].includes(configured)||!restricted(batchURL,'cursor_batch_reviewer')||!restricted(scheduledURL,'grok_second_pass')||
    (!legacyReady&&(legacySupplied||!integrations.mcp))||environment.NODE_TLS_REJECT_UNAUTHORIZED==='0'||integrations.mcp&&!validMcp(integrations.mcp))
    return {status:{writes:'invalid',ready:false},batch:undefined,scheduled:undefined,mcpBatch:undefined,mcpScheduled:undefined,mcpEvents:undefined};
  const options:PostgresReviewerOptions={mode:configured==='on'?'write':'report-only',ready:true};
  const batchStore=factories.batch(batchURL,options);
  let scheduledStore:PostgresReviewerStore;
  try{scheduledStore=factories.scheduled(scheduledURL,options);}catch{
    // Store construction is inert, but release its resources on partial setup.
    void batchStore.close().catch(()=>{});throw new Error('PostgreSQL reviewer composition failed');
  }
  if(integrations.mcp&&(!wireStore(batchStore)||!wireStore(scheduledStore))){
    void Promise.allSettled([batchStore.close(),scheduledStore.close()]);
    return {status:{writes:'invalid',ready:false},batch:undefined,scheduled:undefined,mcpBatch:undefined,mcpScheduled:undefined,mcpEvents:undefined};
  }
  let batchEvents:McpEventIntegration|undefined,scheduledEvents:McpEventIntegration|undefined;
  let mcpBatch:ReturnType<typeof createReviewerMcpHandler>|undefined,mcpScheduled:ReturnType<typeof createReviewerMcpHandler>|undefined;
  try{
    if(integrations.mcp?.events){
      batchEvents=integrations.mcp.events('batch',batchStore as PostgresReviewerAuthorizedStore);
      scheduledEvents=integrations.mcp.events('scheduled',scheduledStore as PostgresReviewerAuthorizedStore);
      if(![batchEvents,scheduledEvents].every(event=>event&&typeof event.tick==='function'&&typeof event.close==='function'))throw new Error('Invalid event composition');
    }
    if(integrations.mcp){
      mcpBatch=createReviewerMcpHandler({role:'batch',resource:integrations.mcp.origin+'/internal/mcp/batch',verifier:integrations.mcp.batch,store:batchStore as PostgresReviewerAuthorizedStore,
        ...(batchEvents?{events:batchEvents.methods,control:batchEvents.control}:{})});
      mcpScheduled=createReviewerMcpHandler({role:'scheduled',resource:integrations.mcp.origin+'/internal/mcp/scheduled',verifier:integrations.mcp.scheduled,store:scheduledStore as PostgresReviewerAuthorizedStore,
        ...(scheduledEvents?{events:scheduledEvents.methods,control:scheduledEvents.control}:{})});
    }
  }catch{
    void Promise.allSettled([mcpBatch?.close(),mcpScheduled?.close(),batchEvents?.close(),scheduledEvents?.close(),batchStore.close(),scheduledStore.close()]);
    return {status:{writes:'invalid',ready:false},batch:undefined,scheduled:undefined,mcpBatch:undefined,mcpScheduled:undefined,mcpEvents:undefined};
  }
  const mcpEvents=batchEvents&&scheduledEvents?{tick:async()=>Promise.all([batchEvents!.tick(),scheduledEvents!.tick()]),close:async()=>{await Promise.all([batchEvents!.close(),scheduledEvents!.close()]);}}:undefined;
  const batchHTTP=createReviewerHandler({protocol:'tsukimi-cursor-review/v1',path:'/internal/cursor-review',responseBytes:65536,
    disabledError:'cursor_reviewer_disabled',request:postgresCursorRequest},{token:batchToken,store:{call:input=>batchStore.call(input),close:async()=>{await mcpBatch?.close();await batchEvents?.close();await batchStore.close();}}});
  const scheduledHTTP=createReviewerHandler({protocol:'tsukimi-scheduled-review/v1',path:'/internal/scheduled-review',responseBytes:262144,
    disabledError:'scheduled_reviewer_disabled',request:postgresScheduledRequest},{token:scheduledToken,store:{call:input=>scheduledStore.call(input),close:async()=>{await mcpScheduled?.close();await scheduledEvents?.close();await scheduledStore.close();}}});
  return {
    status:{writes:configured,ready:true},
    batch:{handle:batchHTTP.handle,close:()=>{void mcpBatch?.close();return batchHTTP.close();}},
    scheduled:{handle:scheduledHTTP.handle,close:()=>{void mcpScheduled?.close();return scheduledHTTP.close();}},
    mcpBatch,mcpScheduled,mcpEvents,
  };
}
