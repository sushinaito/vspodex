import {z} from 'zod';

const uuid=z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const revision=z.string().regex(/^[0-9a-f]{32}$/);
const text=(max:number)=>z.string().max(max).regex(/^[^\u0000\uD800-\uDFFF]*$/u);
const timestamp=text(40).regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/).refine(v=>Number.isFinite(Date.parse(v)));
const scalar=z.union([text(1048576),z.number().finite().refine(v=>!Number.isInteger(v)||Number.isSafeInteger(v)),z.boolean(),z.null()]);
const fields=z.record(scalar);
const predicates=z.union([
  z.object({column:text(64),op:z.literal('in'),values:z.array(scalar).min(1).max(64)}).strict(),
  z.object({column:text(64),op:z.enum(['eq','lt','lte','gt','gte']),value:scalar}).strict(),
]);
const read={table:z.enum(['channel','channel_platform_link','external_stream','external_streamer','stream','stream_classification','stream_collaborator','stream_event','stream_event_stream']),columns:z.array(text(64)).min(1).max(32),where:z.array(predicates).min(1).max(8),limit:z.number().int().min(1).max(64).optional(),after:uuid.nullable().optional()};
export const postgresReadQuery=z.object(read).strict();
export const POSTGRES_IDENTITY_FIELDS=Object.freeze({channel:['display_name','slug','aliases','x_handle','sub_x_handle'],channel_platform_link:['platform_channel_id','platform_handle'],external_streamer:['raw_name','display_name','aliases','platform_handle','platform_channel_id','channel_url','secondary_handle','secondary_channel_id','secondary_channel_url']} as const);
export const postgresIdentityQuery=z.object({...read,table:z.enum(['channel','channel_platform_link','external_streamer']),where:z.array(predicates).max(8).optional(),terms:z.array(text(512).min(1)).min(1).max(4),fields:z.array(text(64)).min(1).max(9),match:z.enum(['exact','contains']),case_sensitive:z.boolean().optional()}).strict();
const host=z.object({stream_id:uuid,host_revision:revision}).strict();
const hosts=z.array(host).min(1).max(64).refine(v=>new Set(v.map(x=>x.stream_id)).size===v.length);
const mutation=z.object({table:z.enum(['stream_collaborator','external_streamer','external_stream','stream_event_stream']),operation:z.enum(['insert','update','delete']),values:fields.optional(),key:fields.optional(),expected:fields.optional()}).strict();
const event=z.object({id:uuid,slug:text(120).min(1),title:text(100).min(1),detection_method:z.literal('collab_overlap'),event_tag:text(100).nullable().optional(),starts_at:timestamp.nullable().optional(),ends_at:timestamp.nullable().optional()}).strict();
const member=z.object({stream_id:uuid,expected_event_id:uuid.nullable(),expected_added_reason:text(1024).nullable(),expected_added_at:timestamp.nullable()}).strict();
const evidence=z.object({host_id:uuid,external_id:uuid,broadcaster_id:text(32).regex(/^[0-9]{1,32}$/),handle:text(25).regex(/^[A-Za-z0-9_]{1,25}$/),broadcast_id:text(32).regex(/^[0-9]{1,32}$/),started_at:timestamp,observed_at:timestamp,expected_updated_at:timestamp.nullable(),title:text(512),thumbnail_url:text(2048).refine(v=>{try{const u=new URL(v);return u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}})}).strict();
const operations=[
  {operation:z.literal('scope')},
  {operation:z.literal('read'),query:postgresReadQuery},
  {operation:z.literal('lookup_identities'),query:postgresIdentityQuery},
  {operation:z.literal('find_collaborators'),stream_id:uuid,suspects:z.array(uuid).max(2).optional()},
  {operation:z.literal('mutate'),hosts,mutations:z.array(mutation).min(1).max(48)},
  {operation:z.literal('classification'),stream_id:uuid,host_revision:revision,expected_revision:revision,reason:text(400).min(1),value:z.object({stream_type:text(40).min(1),game_canonical:text(200).nullable(),resolved_topic_slug:text(200).nullable()}).strict()},
  {operation:z.literal('create_event'),hosts,event,members:z.array(member).min(1).max(64).refine(v=>new Set(v.map(x=>x.stream_id)).size===v.length)},
  {operation:z.literal('upsert_twitch'),hosts,evidence},
] as const;
const batch={protocol:z.literal('tsukimi-cursor-review/v1'),batch_id:uuid,owner_id:uuid};
const scheduled={protocol:z.literal('tsukimi-scheduled-review/v1'),run_id:uuid};
const feature=z.union([z.object(operations[0]),z.object(operations[1]),z.object(operations[2]),z.object(operations[3]),z.object(operations[4]),z.object(operations[5]),z.object(operations[6]),z.object(operations[7])]);
export type PostgresCursorRequest=(z.infer<typeof feature>&{protocol:'tsukimi-cursor-review/v1';batch_id:string;owner_id:string})|{protocol:'tsukimi-cursor-review/v1';operation:'capabilities'}|{protocol:'tsukimi-cursor-review/v1';operation:'claim_ready';owner_id:string}|{protocol:'tsukimi-cursor-review/v1';operation:'finish';batch_id:string;owner_id:string;succeeded:boolean};
export type PostgresScheduledRequest=(z.infer<typeof feature>&{protocol:'tsukimi-scheduled-review/v1';run_id:string})|{protocol:'tsukimi-scheduled-review/v1';operation:'capabilities'};
// Strict unions preserve the existing HTTP protocol names, while these new
// PostgreSQL-only stores use owner-only pull pickup and explicit scheduled runs.
export const postgresCursorRequest:z.ZodType<PostgresCursorRequest>=z.union([
  z.object({protocol:batch.protocol,operation:z.literal('capabilities')}).strict(),
  z.object({protocol:batch.protocol,operation:z.literal('claim_ready'),owner_id:uuid}).strict(),
  ...operations.map(operation=>z.object({...batch,...operation}).strict()),
  z.object({...batch,operation:z.literal('finish'),succeeded:z.boolean()}).strict(),
]) as z.ZodType<PostgresCursorRequest>;
export const postgresScheduledRequest:z.ZodType<PostgresScheduledRequest>=z.union([
  z.object({protocol:scheduled.protocol,operation:z.literal('capabilities')}).strict(),
  ...operations.map(operation=>z.object({...scheduled,...operation}).strict()),
] as unknown as [z.ZodTypeAny,z.ZodTypeAny,...z.ZodTypeAny[]]) as z.ZodType<PostgresScheduledRequest>;
export type PostgresReviewerRequest=PostgresCursorRequest|PostgresScheduledRequest;
export type PostgresHost=z.infer<typeof host>;
export type PostgresMutation=z.infer<typeof mutation>;
