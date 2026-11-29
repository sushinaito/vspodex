import {postgresCursorRequest,postgresScheduledRequest,type PostgresReviewerRequest} from './postgres-contracts';

export type McpReviewerRole='batch'|'scheduled';
type JsonSchema=Record<string,unknown>;
const string=(maxLength:number,minLength?:number):JsonSchema=>({type:'string',maxLength,...(minLength?{minLength}:{}),pattern:'^[^\\u0000\\uD800-\\uDFFF]*$'});
const uuid:JsonSchema={type:'string',pattern:'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'};
const revision:JsonSchema={type:'string',pattern:'^[0-9a-f]{32}$'};
const timestamp:JsonSchema={...string(40),pattern:'^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,6})?(?:Z|[+-]\\d{2}:\\d{2})$',description:'A real, finite ISO timestamp; validated again by the existing reviewer contract.'};
const nullable=(schema:JsonSchema):JsonSchema=>({anyOf:[schema,{type:'null'}]});
const object=(properties:Record<string,JsonSchema>,required=Object.keys(properties)):JsonSchema=>({type:'object',properties,required,additionalProperties:false});
const array=(items:JsonSchema,maxItems:number,minItems?:number):JsonSchema=>({type:'array',items,maxItems,...(minItems?{minItems}:{})});
const enumeration=(values:readonly string[]):JsonSchema=>({type:'string',enum:values});
const scalar:JsonSchema={anyOf:[string(1048576),{type:'number',description:'Finite JSON number; integer values must be safe integers.'},{type:'boolean'},{type:'null'}]};
const fields:JsonSchema={type:'object',additionalProperties:scalar};
const predicates:JsonSchema={anyOf:[object({column:string(64),op:{const:'in'},values:array(scalar,64,1)}),object({column:string(64),op:enumeration(['eq','lt','lte','gt','gte']),value:scalar})]};
const readProperties={table:enumeration(['channel','channel_platform_link','external_stream','external_streamer','stream','stream_classification','stream_collaborator','stream_event','stream_event_stream']),columns:array(string(64),32,1),where:array(predicates,8,1),limit:{type:'integer',minimum:1,maximum:64},after:nullable(uuid)};
const query=object(readProperties,['table','columns','where']);
const identityQuery=object({...readProperties,table:enumeration(['channel','channel_platform_link','external_streamer']),where:array(predicates,8),terms:array(string(512,1),4,1),fields:array(string(64),9,1),match:enumeration(['exact','contains']),case_sensitive:{type:'boolean'}},['table','columns','terms','fields','match']);
const hosts=array(object({stream_id:uuid,host_revision:revision}),64,1);
const mutation=object({table:enumeration(['stream_collaborator','external_streamer','external_stream','stream_event_stream']),operation:enumeration(['insert','update','delete']),values:fields,key:fields,expected:fields},['table','operation']);
const event=object({id:uuid,slug:string(120,1),title:string(100,1),detection_method:{const:'collab_overlap'},event_tag:nullable(string(100)),starts_at:nullable(timestamp),ends_at:nullable(timestamp)},['id','slug','title','detection_method']);
const member=object({stream_id:uuid,expected_event_id:nullable(uuid),expected_added_reason:nullable(string(1024)),expected_added_at:nullable(timestamp)});
const evidence=object({host_id:uuid,external_id:uuid,broadcaster_id:{...string(32),pattern:'^[0-9]{1,32}$'},handle:{...string(25),pattern:'^[A-Za-z0-9_]{1,25}$'},broadcast_id:{...string(32),pattern:'^[0-9]{1,32}$'},started_at:timestamp,observed_at:timestamp,expected_updated_at:nullable(timestamp),title:string(512),thumbnail_url:{...string(2048),description:'Public HTTPS thumbnail URL without username/password, revalidated by the reviewer contract.'}});

interface Operation {operation:string;description:string;properties:Record<string,JsonSchema>;required?:string[];readOnly:boolean;destructive?:boolean}
const common:Operation[]=[
  {operation:'capabilities',description:'Read the restricted reviewer contract and its finite budgets. This admits the original role capability operation; call once per ordinary run.',properties:{},readOnly:true},
  {operation:'scope',description:'Get the original finite review scope for this exact batch owner or scheduled run. Preserve every returned stream UUID and original deadline.',properties:{},readOnly:true},
  {operation:'read',description:'Read a projected, predicate-filtered page from a reviewer-allowed table. The existing role, table/column grants,64-row cap and49KiB result guard remain enforced.',properties:{query},readOnly:true},
  {operation:'lookup_identities',description:'Search allowed public identity fields using at most four exact/contains terms and a finite projected page. Existing semantic field grants remain enforced.',properties:{query:identityQuery},readOnly:true},
  {operation:'find_collaborators',description:'Read cached reverse collaborator evidence for one scoped stream, optionally two suspect UUIDs. Incomplete/truncated/cache-only evidence never authorizes participation or finish.',properties:{stream_id:uuid,suspects:array(uuid,2)},required:['stream_id'],readOnly:true},
  {operation:'mutate',description:'Apply at most48 conditional reviewer-granted corrections with the exact scoped host revisions. Existing row/column grants, expected values and all-or-nothing guards remain enforced.',properties:{hosts,mutations:array(mutation,48,1)},readOnly:false,destructive:true},
  {operation:'classification',description:'Conditionally correct one scoped stream classification using unchanged host and classification revisions. Supply an evidence-backed reason, never infer participation from artwork.',properties:{stream_id:uuid,host_revision:revision,expected_revision:revision,reason:string(400,1),value:object({stream_type:string(40,1),game_canonical:nullable(string(200)),resolved_topic_slug:nullable(string(200))})},readOnly:false,destructive:true},
  {operation:'create_event',description:'Create one conditional collaboration event and at most64 scoped members. Preserve original membership expectations and host revisions; partial/ambiguous evidence is insufficient.',properties:{hosts,event,members:array(member,64,1)},readOnly:false,destructive:true},
  {operation:'upsert_twitch',description:'Conditionally upsert one evidenced live Twitch record for an unchanged scoped host. Use the exact observed broadcaster/broadcast/time evidence; existing semantic safeguards apply.',properties:{hosts,evidence},readOnly:false,destructive:true},
];
const batchOnly:Operation[]=[
  {operation:'claim_ready',description:'Claim at most one original ready batch for this newly generated owner UUID. Call once only; an unknown result must be investigated before any future attempt.',properties:{owner_id:uuid},readOnly:false},
  {operation:'finish',description:'Acknowledge the original batch only after complete coverage under its original owner and lease. succeeded=true requires every mandatory check; incomplete evidence must leave succeeded=false.',properties:{batch_id:uuid,owner_id:uuid,succeeded:{type:'boolean'}},readOnly:false},
];

/** Catalogs only describe the original finite operations; the existing strict
 * Zod and PG semantic contracts remain the authority at invocation time.
 * No generic SQL, table bypass, role selector or token-returning tool exists.
 */
export function reviewerMcpTools(role:McpReviewerRole,requiredScopes:readonly string[]=[]){
  return [...common,...(role==='batch'?batchOnly:[])].map(spec=>{
    const binding:Record<string,JsonSchema>=spec.operation==='capabilities'||spec.operation==='claim_ready'||spec.operation==='finish'?{}:
      role==='batch'?{batch_id:uuid,owner_id:uuid}:{run_id:uuid};
    return {name:'review_'+spec.operation,description:spec.description,
      inputSchema:object({...binding,...spec.properties},[...Object.keys(binding),...(spec.required??Object.keys(spec.properties))]),
      annotations:{readOnlyHint:spec.readOnly,destructiveHint:spec.destructive??false,idempotentHint:false,openWorldHint:false},
      securitySchemes:[{type:'oauth2',scopes:[...requiredScopes]}]};
  });
}

export function parseReviewerMcpCall(role:McpReviewerRole,name:string,input:unknown):PostgresReviewerRequest|undefined {
  const operations=role==='batch'?[...common,...batchOnly]:common;
  const spec=operations.find(operation=>'review_'+operation.operation===name);
  if(!spec||input===null||typeof input!=='object'||Array.isArray(input)||Object.hasOwn(input,'protocol')||Object.hasOwn(input,'operation'))return;
  const message={...input,protocol:role==='batch'?'tsukimi-cursor-review/v1':'tsukimi-scheduled-review/v1',operation:spec.operation};
  const parsed=(role==='batch'?postgresCursorRequest:postgresScheduledRequest).safeParse(message);
  return parsed.success?parsed.data:undefined;
}
