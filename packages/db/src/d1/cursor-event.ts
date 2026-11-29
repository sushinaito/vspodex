import type { AnyD1Database } from 'drizzle-orm/d1';
import { encodeJsonb } from './values';
import { withD1YouTubeCommit } from './youtube-admission';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
export type CursorEventResult = {status: 'applied'; event_id: string; changed: number} |
  {status: 'stale' | 'out_of_scope' | 'conflict'; changed: 0};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && [null,Object.prototype].includes(Object.getPrototypeOf(value));
function fields(value: unknown, allowed: readonly string[], required: readonly string[]): asserts value is Record<string, unknown> {
  if (!plain(value) || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value,key) || value[key] === undefined)) throw new Error('Invalid event/member fields');
}
function uuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Invalid event/member UUID');
  return value.toLowerCase();
}
function text(value: unknown, nullable = false): string | null {
  if (nullable && (value === undefined || value === null)) return null;
  if (typeof value !== 'string') throw new Error('Invalid event/member text');
  return value;
}
/** Keep the six source fractional digits, including PostgreSQL ties-to-even
 * rounding, before converting the whole seconds from an explicit ISO offset.
 * Date alone would silently truncate the concurrency token to milliseconds.
 */
export function normalizeReviewTimestamp(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('Invalid event timestamp');
  const parts = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):?(\d{2}))$/.exec(value);
  if (!parts || parts[1]!.startsWith('0000')) throw new Error('Invalid event timestamp');
  const local = parts[1] + 'T' + parts[2], base = Date.parse(local + 'Z');
  if (!Number.isFinite(base) || new Date(base).toISOString().slice(0,19) !== local) throw new Error('Invalid event timestamp');
  const hour = Number(parts[6] ?? 0), minute = Number(parts[7] ?? 0);
  if (hour > 15 || minute > 59) throw new Error('Invalid event timestamp offset');
  const fraction = parts[3] ?? '', remainder = fraction.slice(6);
  let micro = Number(fraction.slice(0,6).padEnd(6,'0'));
  if (remainder && (remainder[0]! > '5' || remainder[0] === '5' && (/[1-9]/.test(remainder.slice(1)) || micro % 2 === 1))) micro++;
  const offset = (hour*60+minute)*60000*(parts[5] === '-' ? -1 : 1);
  const utc = new Date(base-offset+(micro === 1000000 ? 1000 : 0)).toISOString();
  if (!/^\d{4}-/.test(utc) || utc.startsWith('0000')) throw new Error('Event timestamp outside native range');
  return utc.slice(0,19)+'.'+String(micro%1000000).padStart(6,'0')+'Z';
}

/** Internal implementation of the original 64-member invoker helper. D1
 * serializes commands; a competing successful write becomes stale/conflict.
 * No arbitrary SQL, provider request, automatic retry or background lease.
 */
export async function createD1CursorEvent(binding: Binding, batch: string, owner: string, eventInput: unknown, memberInput: unknown, signal?: AbortSignal): Promise<CursorEventResult> {
  const batchId = uuid(batch), ownerId = uuid(owner);
  const {event,members}=prepareReviewEvent(eventInput,memberInput);
  return applyReviewEvent(binding,'app_cursor_event',{batch:batchId,owner:ownerId,event,members},signal);
}

/** Original grok_second_pass invoker helper; retains its full64-member surface. */
export async function createD1ScheduledEvent(binding: Binding, eventInput: unknown, memberInput: unknown, signal?: AbortSignal): Promise<CursorEventResult> {
  const {event,members}=prepareReviewEvent(eventInput,memberInput);
  return applyReviewEvent(binding,'app_scheduled_event',{event,members},signal);
}

async function applyReviewEvent(binding: Binding, table: 'app_cursor_event' | 'app_scheduled_event', input: ReturnType<typeof prepareReviewEvent> & {batch?: string; owner?: string}, signal?: AbortSignal): Promise<CursorEventResult> {
  const {event,members}=input;
  const request = JSON.stringify(input);
  if (bytes(request)>98304) throw new Error('Normalized event request exceeds96KiB');
  signal?.throwIfAborted();
  try {
    const result = await withD1YouTubeCommit(5000,()=>binding.batch([
      binding.prepare("INSERT INTO "+table+"(id,request,started_ms)VALUES(1,?,CAST(unixepoch('subsec') * 1000 AS INTEGER))").bind(request),
      binding.prepare("SELECT json_object('status',status,'changed',changed,'event_id',CASE WHEN status='applied' THEN json_extract(request,'$.event.id') END) wire FROM "+table+" WHERE id=1"),
      binding.prepare("UPDATE "+table+" SET final_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=1"),
    ]),signal);
    if (!Array.isArray(result) || result.length!==3 || bytes(JSON.stringify(result))>4096 || result.some(value => !value || value.success!==true || !Array.isArray(value.results) || !Number.isSafeInteger(value.meta?.changes) || value.meta.changes<0)) throw new Error('Invalid event receipt');
    const rows = result[1]!.results as Record<string,unknown>[];
    if (rows.length!==1 || typeof rows[0]!.wire!=='string') throw new Error('Missing event receipt');
    const value: unknown = JSON.parse(rows[0]!.wire);
    if (!plain(value) || Object.keys(value).sort().join(',')!=='changed,event_id,status') throw new Error('Unknown event receipt');
    if (value.status==='applied' && value.event_id===event.id && value.changed===members.length) return {status:'applied',event_id:event.id,changed:members.length};
    if (['stale','out_of_scope','conflict'].includes(value.status as string) && value.changed===0 && value.event_id===null) return {status:value.status as 'stale'|'out_of_scope'|'conflict',changed:0};
    throw new Error('Unknown event outcome');
  } catch (cause) {
    throw new Error('Cursor event rejected or unknown; verify state before any later attempt',{cause});
  }
}

/** Shared source-shape and timestamp normalization; authority stays in the fixed entrypoint. */
export function prepareReviewEvent(eventInput:unknown,memberInput:unknown,maxMembers=64) {
  fields(eventInput,['id','slug','title','event_tag','detection_method','starts_at','ends_at'],['id','slug','title','detection_method']);
  if (!Array.isArray(memberInput) || memberInput.length<1 || memberInput.length>maxMembers) throw new Error(`Event requires1..${maxMembers}members`);
  const keys = ['stream_id','expected_event_id','expected_added_reason','expected_added_at'];
  for (const member of memberInput) fields(member,keys,keys);
  // Source jsonb::text spacing and UTF-8 bytes are part of the 64KiB guard.
  // Parse a validated copy before any await to prevent caller mutation.
  const eventWire = encodeJsonb(eventInput), memberWire = encodeJsonb(memberInput);
  if (bytes(eventWire)+bytes(memberWire)>65536) throw new Error('Event input exceeds64KiB');
  const raw = JSON.parse(eventWire) as Record<string,unknown>;
  const event = {id:uuid(raw.id),slug:text(raw.slug)!,title:text(raw.title)!,event_tag:text(raw.event_tag,true),detection_method:text(raw.detection_method)!,starts_at:normalizeReviewTimestamp(raw.starts_at),ends_at:normalizeReviewTimestamp(raw.ends_at)};
  if (!event.slug.replace(/^ +| +$/g,'') || !event.title.replace(/^ +| +$/g,'')) throw new Error('Event slug and title are required');
  const members = (JSON.parse(memberWire) as Record<string,unknown>[]).map(member => ({
    stream_id:uuid(member.stream_id),expected_event_id:member.expected_event_id===null?null:uuid(member.expected_event_id),
    expected_added_reason:text(member.expected_added_reason,true),expected_added_at:normalizeReviewTimestamp(member.expected_added_at),
  }));
  if (new Set(members.map(member => member.stream_id)).size !== members.length) throw new Error('Event members must be distinct');
  return {event,members};
}
