import {z} from 'zod';

export const CURSOR_REVIEW_PROTOCOL = 'tsukimi-cursor-review/v1' as const;
const protocol = z.literal(CURSOR_REVIEW_PROTOCOL);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const owner = {batch_id:uuid,owner_id:uuid};
// Column grants, exact unique selectors, wire values and final ownership are
// validated by the native writer before/in its atomic transaction. No SQL is
// accepted by this protocol; outer fields cannot select a role or connection.
export const cursorReviewerRequest = z.discriminatedUnion('operation',[
  z.object({protocol,operation:z.literal('capabilities')}).strict(),
  z.object({protocol,operation:z.literal('claim'),...owner}).strict(),
  z.object({protocol,operation:z.literal('scope'),...owner}).strict(),
  z.object({protocol,operation:z.literal('lookup_identities'),...owner,query:z.record(z.unknown())}).strict(),
  z.object({protocol,operation:z.literal('find_collaborators'),...owner,stream_id:uuid,suspects:z.array(uuid).max(2).optional()}).strict(),
  z.object({protocol,operation:z.literal('party_recheck'),...owner,stream_id:uuid,external_id:uuid,peer_id:uuid}).strict(),
  z.object({protocol,operation:z.literal('read'),...owner,query:z.record(z.unknown())}).strict(),
  z.object({protocol,operation:z.literal('mutate'),...owner,mutations:z.array(z.unknown()).min(1).max(48)}).strict(),
  z.object({protocol,operation:z.literal('create_event'),...owner,event:z.record(z.unknown()),members:z.array(z.record(z.unknown())).min(1).max(64)}).strict(),
  z.object({protocol,operation:z.literal('upsert_twitch'),...owner,evidence:z.record(z.unknown())}).strict(),
  z.object({protocol,operation:z.literal('finish'),...owner,succeeded:z.boolean()}).strict(),
]);
export type CursorReviewerRequest = z.infer<typeof cursorReviewerRequest>;
export interface CursorReviewerStore {
  call(request:CursorReviewerRequest):Promise<unknown>;
  close():Promise<void>;
}
export class CursorReportOnly extends Error {
  constructor() { super('review_report_only'); }
}
