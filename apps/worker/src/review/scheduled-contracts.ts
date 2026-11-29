import {z} from 'zod';
export const SCHEDULED_REVIEW_PROTOCOL='tsukimi-scheduled-review/v1' as const;
const protocol=z.literal(SCHEDULED_REVIEW_PROTOCOL);
const uuid=z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
export const scheduledReviewerRequest=z.discriminatedUnion('operation',[
  z.object({protocol,operation:z.literal('capabilities')}).strict(),
  z.object({protocol,operation:z.literal('scope')}).strict(),
  z.object({protocol,operation:z.literal('read'),query:z.record(z.unknown())}).strict(),
  z.object({protocol,operation:z.literal('lookup_identities'),query:z.record(z.unknown())}).strict(),
  z.object({protocol,operation:z.literal('find_collaborators'),stream_id:uuid,run_id:uuid,suspects:z.array(uuid).max(2).optional()}).strict(),
  z.object({protocol,operation:z.literal('party_recheck'),run_id:uuid,stream_id:uuid,external_id:uuid,peer_id:uuid}).strict(),
  z.object({protocol,operation:z.literal('mutate'),mutations:z.array(z.unknown()).min(1).max(48)}).strict(),
  z.object({protocol,operation:z.literal('create_event'),event:z.record(z.unknown()),members:z.array(z.record(z.unknown())).min(1).max(64)}).strict(),
  z.object({protocol,operation:z.literal('upsert_twitch'),evidence:z.record(z.unknown())}).strict(),
]);
export type ScheduledReviewerRequest=z.infer<typeof scheduledReviewerRequest>;
export interface ScheduledReviewerStore {
  call(request:ScheduledReviewerRequest):Promise<unknown>;
  close():Promise<void>;
}
