import {reviewRealDecimal,reviewRealPredicate} from './review-real';
import { createD1CursorEvent, createD1ScheduledEvent } from './cursor-event';
import type { AnyD1Database } from 'drizzle-orm/d1';
import { withD1YouTubeCommit } from './youtube-admission';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
type Wire = string | number | null;
type Fields = Record<string, Wire>;
const externalStreamer = ['id','raw_name','display_name','platform','channel_url','platform_handle','platform_channel_id','avatar_url','first_seen_stream_id','review_status','created_at','updated_at','secondary_platform','secondary_handle','secondary_channel_id','secondary_channel_url','aliases'] as const;
const externalStream = ['id','external_streamer_id','platform','platform_video_id','title','description','thumbnail_url','status','scheduled_start_at','actual_start_at','actual_end_at','detected_via_stream_id','expires_at','last_polled_at','created_at','updated_at','watch_status_checked_at'] as const;
const member = ['stream_id','event_id','added_reason','added_at'] as const;
type Grants = {insert?: readonly string[]; update?: readonly string[]; delete?: boolean};
/** Shared column grants from0074 and the original grok_second_pass role SQL.
 * This is not an authentication API
 * and does not confer the backend D1 binding or SQL transport on the reviewer.
 */
export const CURSOR_REVIEW_GRANTS: Readonly<Record<string, Readonly<Grants>>> = Object.freeze({
  stream_classification: Object.freeze({update: Object.freeze(['stream_type','game_canonical','resolved_topic_slug','raw_json'])}),
  stream_collaborator: Object.freeze({insert: Object.freeze(['stream_id','raw_name','matched_channel_id','external_streamer_id','confidence','review_status','source']), update: Object.freeze(['review_status','matched_channel_id','external_streamer_id'])}),
  external_streamer: Object.freeze({insert: Object.freeze(externalStreamer), update: externalStreamer}),
  external_stream: Object.freeze({insert: Object.freeze(externalStream), update: externalStream}),
  stream_event: Object.freeze({insert: Object.freeze(['id','slug','title','event_tag','detection_method','starts_at','ends_at','created_at','updated_at'])}),
  stream_event_stream: Object.freeze({insert: Object.freeze(member), update: member, delete: true}),
});
const columns: Record<string, readonly string[]> = {
  stream_classification: ['stream_id','stream_type','game_canonical','resolved_topic_slug','confidence','model','raw_json','classified_at'],
  stream_collaborator: ['id','stream_id','raw_name','matched_channel_id','match_score','confidence','review_status','created_at','external_streamer_id','source','external_youtube_stream_id','external_twitch_stream_id'],
  external_streamer: externalStreamer, external_stream: externalStream,
  stream_event: ['id','slug','title','event_tag','detection_method','starts_at','ends_at','created_at','updated_at','description','banner_hidden'],
  stream_event_stream: member,
};
const realColumn=(table:string,column:string)=>(table==='stream_classification'&&column==='confidence')||(table==='stream_collaborator'&&['match_score','confidence'].includes(column));
const selectors: Record<string, readonly (readonly string[])[]> = {
  stream_classification: [['stream_id']], stream_collaborator: [['id'],['stream_id','raw_name']],
  external_streamer: [['id']], external_stream: [['id'],['platform','platform_video_id']],
  stream_event: [['id']], stream_event_stream: [['stream_id']],
};
const primary = (table: string) => table === 'stream_classification' || table === 'stream_event_stream' ? 'stream_id' : 'id';
const CLOCK = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const utf8 = new TextEncoder();
const size = (value: string) => utf8.encode(value).byteLength;
const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && [null,Object.prototype].includes(Object.getPrototypeOf(value));
const quote = (value: string) => '"' + value + '"';
function fields(input: unknown, allowed: readonly string[], required: boolean): Fields {
  if (!plain(input) || (required && Object.keys(input).length === 0)) throw new Error('Invalid Cursor mutation fields');
  return Object.fromEntries(Object.entries(input).map(([key, value]) => {
    if (!allowed.includes(key)) throw new Error('Cursor column permission denied');
    if (value !== null && typeof value !== 'string' && typeof value !== 'number') throw new Error('Invalid Cursor bound value');
    if ((typeof value === 'number' && !Number.isFinite(value)) ||
        (typeof value === 'string' && (/[\uD800-\uDFFF]/u.test(value) || value.includes('\0')))) throw new Error('Invalid Cursor bound value');
    return [key, value as Wire];
  }));
}
const owner = `EXISTS(SELECT 1 FROM cursor_review__batches b JOIN app_cursor_write w ON w.batch_id=b.id WHERE w.id=1 AND b.owner_id=w.owner_id AND b.state='running' AND b.lease_until>${CLOCK})`;
const inScope = (value: string) => `EXISTS(SELECT 1 FROM cursor_review__batches b JOIN app_cursor_write w ON w.batch_id=b.id,json_each(b.stream_ids) allowed WHERE w.id=1 AND allowed.value=${value})`;
const checked = (condition: string, message: string) => `json(CASE WHEN ${condition} THEN '1' ELSE '${message}' END)`;
function receipt(input: unknown) {
  const value = input as {success?: unknown; results?: unknown; meta?: {changes?: unknown}};
  if (!value || value.success !== true || !Array.isArray(value.results) || value.results.some(row => !plain(row)) ||
      !Number.isSafeInteger(value.meta?.changes) || (value.meta!.changes as number)<0) throw new Error('Unknown Cursor mutation receipt');
  return value.results as Record<string, unknown>[];
}

/** Trusted structured writer. Each mutation addresses one unique row; all must
 * match or the complete transaction rolls back. Direct writes receive the
 * source role/ownership checks, while existing trusted trigger effects retain
 * their source SECURITY DEFINER behavior. No arbitrary SQL leaves this factory.
 * createEvent preserves the separate source64-member atomic helper.
 */
function createMutationWriter(binding: Binding, scheduled: boolean) {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function') throw new Error('A native Cursor write binding is required');
  const context = scheduled ? 'app_scheduled_write' : 'app_cursor_write';
  const authority = scheduled ? '1' : owner;
  return async (ownership: {batch: string; ownerId: string} | null, input: unknown, signal?: AbortSignal): Promise<{changed: number; rows: Record<string, unknown>[]}> => {
      const batch = ownership?.batch, ownerId = ownership?.ownerId;
      if (scheduled ? ownership !== null : typeof batch !== 'string' || !UUID.test(batch) || typeof ownerId !== 'string' || !UUID.test(ownerId)) throw new Error('Invalid reviewer ownership identity');
      if (!Array.isArray(input) || input.length<1 || input.length>48) throw new Error('Cursor mutation count must be1..48');
      signal?.throwIfAborted();
      const events: string[] = [];
      const commands = input.map(value => {
        if (!plain(value) || Object.keys(value).some(k => !['table','operation','key','values','expected'].includes(k)) ||
            typeof value.table !== 'string' || !Object.hasOwn(CURSOR_REVIEW_GRANTS,value.table) ||
            !['insert','update','delete'].includes(value.operation as string)) throw new Error('Invalid Cursor mutation');
        const table = value.table, operation = value.operation as 'insert'|'update'|'delete', grant = CURSOR_REVIEW_GRANTS[table]!;
        if (!grant[operation]) throw new Error('Cursor operation permission denied');
        if (operation==='insert' && (value.key!==undefined || value.expected!==undefined) || operation==='delete' && value.values!==undefined) throw new Error('Invalid Cursor mutation shape');
        const values = operation==='delete' ? {} : fields(value.values,grant[operation] as readonly string[],true);
        const key = operation==='insert' ? {} : fields(value.key,columns[table]!,true);
        if (operation!=='insert' && !selectors[table]!.some(keys => keys.length===Object.keys(key).length && keys.every(k => Object.hasOwn(key,k)))) throw new Error('Cursor selector must identify one unique row');
        const expected = value.expected===undefined ? {} : fields(value.expected,columns[table]!,false);
        for(const [column,input] of Object.entries(values))if(realColumn(table,column)&&input!==null)values[column]=reviewRealDecimal(input);
        if (operation==='insert' && table==='stream_collaborator') values.source='manual:grok-review';
        if (operation==='insert' && table==='stream_event') {
          if (values.id===undefined) values.id=crypto.randomUUID();
          if (typeof values.id!=='string' || !UUID.test(values.id)) throw new Error('Invalid Cursor event identity');
          events.push(values.id);
        }
        return {table,operation,key,values,expected};
      });
      // Copy and validate everything before awaiting; callers cannot rewrite a
      // pending command. Values are native driver scalars; JSON/arrays are text.
      if (size(JSON.stringify(commands))>1048576) throw new Error('Cursor mutation input exceeds1MiB');
      const statements = scheduled ? [binding.prepare('INSERT INTO app_scheduled_write(id,started_ms,expected,changed)VALUES(1,'+MS+',?,0)').bind(commands.length)] : [binding.prepare(
        "INSERT INTO app_cursor_write(id,batch_id,owner_id,started_ms,expected,changed) SELECT json(CASE WHEN EXISTS(SELECT 1 FROM cursor_review__batches WHERE id=? AND owner_id=? AND state='running' AND lease_until>" + CLOCK + ") THEN '1' ELSE 'Cursor ownership missing or expired' END),?,?," + MS + ',?,0',
      ).bind(batch,ownerId,batch,ownerId,commands.length)];
      for (const command of commands) {
        const {table,operation,key,values,expected} = command, target=quote('public__'+table), params: Wire[]=[];
        const bind=(value: Wire) => {params.push(value); return '?'+params.length;};
        const current=(column: string) => target+'.'+quote(column);
        let guard=authority;
        const targetColumn = ['stream_classification','stream_collaborator','stream_event_stream'].includes(table) ? 'stream_id' : table==='external_stream' ? 'detected_via_stream_id' : null;
        if (targetColumn && !scheduled) {
          if (operation!=='insert') guard+=' AND '+inScope(current(targetColumn));
          if (operation!=='delete') guard+=' AND '+inScope(Object.hasOwn(values,targetColumn) ? bind(values[targetColumn]!) : operation==='insert' ? 'NULL' : current(targetColumn));
        }
        const scope=checked(guard,'Cursor write outside active ownership');
        let sql: string;
        if (operation==='insert') {
          const keys=Object.keys(values);
          sql='INSERT INTO '+target+'('+keys.map(quote).join(',')+') SELECT '+keys.map(k=>bind(values[k]!)).join(',')+' WHERE '+scope;
        } else {
          const condition=Object.entries({...key,...expected}).map(([k,v])=>realColumn(table,k)?reviewRealPredicate(current(k),'eq',[v],bind):current(k)+' IS '+bind(v)).join(' AND ');
          // Do not let a supplied old-value predicate replace a primary key.
          const keyCondition=Object.entries(key).map(([k,v])=>current(k)+' IS '+bind(v)).join(' AND ');
          sql=operation==='delete' ? 'DELETE FROM '+target+' WHERE '+keyCondition+' AND '+condition+' AND '+scope :
            'UPDATE '+target+' SET '+Object.entries(values).map(([k,v])=>quote(k)+'='+bind(v)).join(',')+' WHERE '+keyCondition+' AND '+condition+' AND '+scope;
        }
        statements.push(binding.prepare(sql+' RETURNING '+quote(primary(table))).bind(...params));
        // changes() counts the direct DML, excluding trusted trigger effects.
        statements.push(binding.prepare('UPDATE '+context+' SET changed=changed+changes() WHERE id=1 RETURNING changed'));
      }
      statements.push(binding.prepare('SELECT changed,'+checked(authority+' AND '+MS+'>=started_ms AND '+MS+'<started_ms+5000 AND changed=expected AND NOT EXISTS(SELECT 1 FROM json_each(?) event WHERE NOT EXISTS(SELECT 1 FROM public__stream_event_stream m WHERE m.event_id=event.value))','Cursor write stale,expired,or missing event members')+' verified FROM '+context+' WHERE id=1').bind(JSON.stringify(events)));
      statements.push(binding.prepare('DELETE FROM '+context+' WHERE id=1'));
      try {
        const result=await withD1YouTubeCommit(5000,()=>binding.batch(statements),signal);
        if (!Array.isArray(result) || result.length!==statements.length || size(JSON.stringify(result))>65536) throw new Error('Invalid Cursor write acknowledgement');
        const rows=result.map(receipt), final=rows.at(-2);
        if (final?.length!==1 || final[0]!.verified!=='1' || final[0]!.changed!==commands.length) throw new Error('Unknown Cursor write completion');
        const changed=commands.map((command,i)=>{
          const row=rows[1+2*i],counter=rows[2+2*i];
          if (row?.length!==1 || counter?.length!==1 || counter[0]!.changed!==i+1 || typeof row[0]![primary(command.table)]!=='string' || !UUID.test(row[0]![primary(command.table)] as string)) throw new Error('Unknown Cursor mutation acknowledgement');
          return row[0]!;
        });
        return {changed:commands.length,rows:changed};
      } catch (cause) {
        throw new Error('Cursor write rejected or unknown; verify state before any later attempt',{cause});
      }
  };
}

/** Batch identity is mandatory and checked inside every atomic mutation. */
export function createD1CursorWriter(binding: Binding) {
  const mutate = createMutationWriter(binding, false);
  return {
    storage: 'd1' as const,
    createEvent: (batch: string, ownerId: string, event: unknown, members: unknown, signal?: AbortSignal) => createD1CursorEvent(binding,batch,ownerId,event,members,signal),
    mutate: (batch: string, ownerId: string, input: unknown, signal?: AbortSignal) => mutate({batch,ownerId},input,signal),
  };
}

/** Fixed trusted scheduled-role entrypoint. This has the original source role's
 * grants, not the separate Grok correction MCP's limits. It accepts neither a
 * role nor batch credentials and installs no route, token, schedule or runtime.
 */
export function createD1ScheduledWriter(binding: Binding) {
  const mutate = createMutationWriter(binding, true);
  return {
    storage: 'd1' as const,
    createEvent: (event: unknown, members: unknown, signal?: AbortSignal) => createD1ScheduledEvent(binding,event,members,signal),
    mutate: (input: unknown, signal?: AbortSignal) => mutate(null,input,signal),
  };
}
