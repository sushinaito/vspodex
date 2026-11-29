import type {AnyD1Database} from 'drizzle-orm/d1';
import {withD1YouTubeCommit} from './youtube-admission';
import {CORRECTION_STATUS_SCOPE} from './correction-tools';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const CLOCK="(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const CLOCK_SECONDS=`substr(${CLOCK},1,19)`;
/** Reviewer hides per UTC day; each is reversible with review_restore_stream. */
export const REVIEW_HIDE_DAILY_LIMIT=6;
export const REVIEW_HIDE_REASONS=['upstream_gone','duplicate_stream','not_a_stream','wrong_channel'] as const;
/** Per-locale replacement text. With JSON's worst-case six bytes per UTF-16
 * unit, four locales and the longest reason still fit the corrections
 * endpoint's 16 KiB request bound. */
export const EVENT_DESCRIPTION_MAX=400;
export interface CorrectionOutcome {status:string;changed:0|1}

const bytes=(s:string)=>new TextEncoder().encode(s).byteLength;
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const hash=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{32}$/.test(v);
async function run(binding:Binding,statements:ReturnType<Binding['prepare']>[]) {
  const results=await withD1YouTubeCommit(3000,()=>binding.batch(statements));
  if(!Array.isArray(results)||results.length!==statements.length||bytes(JSON.stringify(results))>8192||results.some(r=>!r||r.success!==true||!Array.isArray(r.results)))throw new Error('Invalid moderation receipt');
  return results.map(r=>r.results as Record<string,unknown>[]);
}
const done=(status:string,changed:0|1=0):CorrectionOutcome=>({status,changed});
const unknown=(cause:unknown)=>new Error('Moderation rejected or unknown; verify state before any later attempt',{cause});

/** The stream rows a reviewer may hide: visible, scheduled or ended within the
 * correction window, on an active approved channel. Live streams are refused:
 * ending a live stream stays with the worker's status pipeline. */
const HIDEABLE=`FROM public__stream s JOIN public__channel c ON c.id=s.channel_id JOIN app_correction_revision r ON r.stream_id=s.id
 WHERE s.id=?1 AND s.is_hidden=0 AND ${CORRECTION_STATUS_SCOPE('s')} AND c.is_active=1 AND c.review_status='approved'`;
/** Every successful hide leaves an immutable history row (no foreign key, so
 * deleting a stream never refunds a spent hide); the daily limit counts them. */
const HIDES_TODAY=`(SELECT count(*) FROM app_review_hide_event WHERE hidden_at>=substr(${CLOCK},1,10))`;

/** Reversibly hide one stream against its host revision. hidden_reason stays
 * within the stream table's CHECK: upstream_gone keeps that reason, the others
 * hide with NULL (as the old stream-health hides did). The app_review_hide
 * ledger marks the current hide as the reviewer's until another writer changes
 * the stream's visibility (its trigger closes the row); at most
 * REVIEW_HIDE_DAILY_LIMIT hides per UTC day. */
export async function hideD1ReviewStream(binding:Binding,input:{stream_id:string;host_revision:string;hidden_reason:string}):Promise<CorrectionOutcome> {
  const id=String(input.stream_id).toLowerCase();
  if(!uuid(id)||!hash(input.host_revision)||!(REVIEW_HIDE_REASONS as readonly string[]).includes(input.hidden_reason))throw new Error('Invalid hide request');
  try {
    const [found,today,updated,recorded,counted]=await run(binding,[
      binding.prepare(`SELECT s.status,r.host_revision ${HIDEABLE}`).bind(id),
      binding.prepare(`SELECT ${HIDES_TODAY} n`),
      binding.prepare(`UPDATE public__stream SET is_hidden=1,hidden_reason=CASE WHEN ?3='upstream_gone' THEN 'upstream_gone' END,updated_at=${CLOCK}
        WHERE id IN(SELECT s.id ${HIDEABLE} AND s.status<>'live' AND r.host_revision=?2) AND ${HIDES_TODAY}<${REVIEW_HIDE_DAILY_LIMIT} RETURNING id`).bind(id,input.host_revision,input.hidden_reason),
      // Only when the hide above changed its one row.
      binding.prepare(`INSERT INTO app_review_hide(stream_id,reason,hidden_at,restored_at) SELECT ?1,?2,${CLOCK},NULL WHERE changes()=1
        ON CONFLICT(stream_id) DO UPDATE SET reason=excluded.reason,hidden_at=excluded.hidden_at,restored_at=NULL RETURNING stream_id`).bind(id,input.hidden_reason),
      // Only when the ledger row above was written.
      binding.prepare(`INSERT INTO app_review_hide_event(stream_id,hidden_at) SELECT ?1,${CLOCK} WHERE changes()=1 RETURNING id`).bind(id),
    ]);
    if(updated!.length===1&&recorded!.length===1&&counted!.length===1)return done('applied',1);
    if(updated!.length||recorded!.length||counted!.length)throw new Error('Invalid moderation receipt');
    if(!found!.length)return done('out_of_scope');
    if(found![0]!.status==='live')return done('live_stream');
    if(found![0]!.host_revision!==input.host_revision)return done('stale');
    if(Number(today![0]!.n)>=REVIEW_HIDE_DAILY_LIMIT)return done('hide_limit');
    // Found, current and under the limit, yet nothing changed: within one
    // transaction only the clock moved, so the scope window expired between the
    // statements. Nothing was written.
    return done('out_of_scope');
  }catch(error){throw unknown(error);}
}

/** Undo the reviewer's current hide: unhide as manual_unhide (the stream
 * table's marker for a deliberate unhide). Only while the ledger row is open:
 * any other writer's visibility change (a pipeline recovery, a later pipeline
 * hide) has already closed it, so pipeline hides are never touched. */
export async function restoreD1ReviewStream(binding:Binding,input:{stream_id:string}):Promise<CorrectionOutcome> {
  const id=String(input.stream_id).toLowerCase();
  if(!uuid(id))throw new Error('Invalid restore request');
  try {
    const [ledger,updated]=await run(binding,[
      binding.prepare('SELECT h.restored_at,s.is_hidden FROM app_review_hide h JOIN public__stream s ON s.id=h.stream_id WHERE h.stream_id=?1').bind(id),
      // The visibility trigger closes the ledger row in this same statement.
      binding.prepare(`UPDATE public__stream SET is_hidden=0,hidden_reason='manual_unhide',updated_at=${CLOCK}
        WHERE id=?1 AND is_hidden=1 AND EXISTS(SELECT 1 FROM app_review_hide h WHERE h.stream_id=?1 AND h.restored_at IS NULL
        AND public__stream.hidden_reason IS (CASE h.reason WHEN 'upstream_gone' THEN 'upstream_gone' END)) RETURNING id`).bind(id),
    ]);
    if(updated!.length===1)return done('applied',1);
    if(updated!.length)throw new Error('Invalid moderation receipt');
    const row=ledger![0];
    if(!row||row.restored_at!==null)return done('not_reviewer_hidden');
    return done('stale');
  }catch(error){throw unknown(error);}
}

export const EVENT_LOCALES=['en','ja','zh-Hans','zh-Hant'] as const;
/** Descriptions render on the public site: plain text only. Refuses schemes,
 * www., markdown links, tags and angle brackets, and any domain-like token: a
 * letter or digit, a dot, then two or more letters in any script, each with
 * its combining marks (t.co, nasa.gov, example.co.jp, 例え.みんな, example.भारत),
 * and punycode. Ordinary punctuation
 * (e.g., p.m., U.S., No.1, Vol.2) stays allowed; write "Mr. Smith", not "Mr.Smith". */
const LINK_OR_MARKUP=/:\/\/|\bwww\.|\]\(|<[^>]*>|[<>]|[\p{L}\p{N}]\p{M}*\.(?:\p{L}\p{M}*){2,}|xn--/iu;
/** Text that can be stored and bound: no NUL, no lone surrogates. */
const WELL_FORMED=/\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export type EventDescription=Partial<Record<typeof EVENT_LOCALES[number],string>>;
export interface EventMetadata {description:EventDescription|null;banner_hidden:boolean}
const canonical=(d:EventDescription|null)=>d===null?null:JSON.stringify(Object.fromEntries(EVENT_LOCALES.filter(k=>d[k]!==undefined).map(k=>[k,d[k]])));
const flag=(b:boolean)=>b?1:0;
/** The event's metadata revision: a random token that triggers rewrite on
 * insert and on any description or banner_hidden change. Stored text is never
 * read back, so every receipt stays small whatever the description holds. */
const REVISION='(SELECT token FROM app_review_event_revision WHERE event_id=?1)';

/** Read-only: the event's metadata revision (what review_event_metadata
 * expects), its banner flag and the length of each stored locale, computed in
 * SQL. The text itself is read elsewhere; it never crosses this acknowledgment. */
export async function snapshotD1EventMetadata(binding:Binding,input:{event_id:string}):Promise<Record<string,unknown>> {
  const id=String(input.event_id).toLowerCase();
  if(!uuid(id))throw new Error('Invalid event snapshot request');
  // SQLite's length() stops at an embedded NUL: count the decoded value after
  // turning escaped NULs into another one-character escape in its JSON form.
  const lengths=EVENT_LOCALES.map((k,i)=>`CASE WHEN json_valid(description) AND json_type(description,'$."${k}"')='text' THEN length(json_extract(replace(json_quote(json_extract(description,'$."${k}"')),'\\u0000','\\u0001'),'$')) END l${i}`).join(',');
  try {
    const [rows]=await run(binding,[binding.prepare(`SELECT ${REVISION} revision,banner_hidden,${lengths} FROM public__stream_event WHERE id=?1`).bind(id)]);
    const row=rows![0];
    if(!row)return {status:'missing_event'};
    const locales:Record<string,number>={};
    EVENT_LOCALES.forEach((k,i)=>{const n=row['l'+i];if(n!==null&&n!==undefined)locales[k]=Number(n);});
    return {status:'found',revision:typeof row.revision==='string'?row.revision:null,banner_hidden:Number(row.banner_hidden)===1,locales};
  }catch(error){throw unknown(error);}
}

/** Curate one event's per-locale description (a JSON object keyed by locale)
 * and banner flag against the revision from review_event_snapshot. One batch:
 * the comparison and the conditional write see the same state. */
export async function editD1EventMetadata(binding:Binding,input:{event_id:string;expected_revision:string;value:EventMetadata}):Promise<CorrectionOutcome> {
  const id=String(input.event_id).toLowerCase(),v=input.value;
  const valid=!!v&&typeof v.banner_hidden==='boolean'&&(v.description===null||typeof v.description==='object'&&!Array.isArray(v.description)&&Object.entries(v.description).every(([k,t])=>(EVENT_LOCALES as readonly string[]).includes(k)&&typeof t==='string'&&t.trim().length>0&&[...t].length<=EVENT_DESCRIPTION_MAX));
  if(!uuid(id)||!hash(input.expected_revision)||!valid)throw new Error('Invalid event metadata request');
  if(v.description&&Object.values(v.description).some(text=>WELL_FORMED.test(String(text))||LINK_OR_MARKUP.test(String(text))))return done('invalid_description');
  const next=canonical(v.description),banner=flag(v.banner_hidden);
  try {
    const [found,updated]=await run(binding,[
      binding.prepare(`SELECT ${REVISION} IS ?2 current,(description IS ?3 AND banner_hidden=?4) same FROM public__stream_event WHERE id=?1`).bind(id,input.expected_revision,next,banner),
      binding.prepare(`UPDATE public__stream_event SET description=?3,banner_hidden=?4,updated_at=${CLOCK}
        WHERE id=?1 AND ${REVISION} IS ?2 AND NOT(description IS ?3 AND banner_hidden=?4) RETURNING id`).bind(id,input.expected_revision,next,banner),
    ]);
    if(updated!.length===1)return done('applied',1);
    if(updated!.length)throw new Error('Invalid moderation receipt');
    if(!found!.length)return done('missing_event');
    if(Number(found![0]!.current)!==1)return done('stale');
    if(Number(found![0]!.same)===1)return done('unchanged');
    throw new Error('Invalid moderation receipt');
  }catch(error){throw unknown(error);}
}

/** Reviewer provider calls reserved durably before any outbound request, so a
 * worker restart never resets the bounds: Twitch lookups per rolling hour,
 * alerts per UTC day, and one alert per key per six hours. A reservation is
 * kept whatever the outbound call does. */
export const REVIEW_LOOKUPS_PER_HOUR=30,REVIEW_ALERTS_PER_DAY=12,REVIEW_ALERT_DEDUPE_HOURS=6;
export async function reserveD1ReviewProviderUse(binding:Binding,input:{kind:'lookup'|'alert';key:string}):Promise<{status:'reserved'|'duplicate'|'limit'}> {
  if(input?.kind!=='lookup'&&input?.kind!=='alert'||typeof input.key!=='string'||!/^[A-Za-z0-9._-]{1,64}$/.test(input.key))throw new Error('Invalid provider reservation');
  const since=input.kind==='lookup'?`strftime('%Y-%m-%dT%H:%M:%S',${CLOCK_SECONDS},'-1 hours')`:`substr(${CLOCK},1,10)`;
  const limit=input.kind==='lookup'?REVIEW_LOOKUPS_PER_HOUR:REVIEW_ALERTS_PER_DAY;
  const dup=input.kind==='alert'?`EXISTS(SELECT 1 FROM app_review_provider_use WHERE kind='alert' AND key=?2 AND used_at>strftime('%Y-%m-%dT%H:%M:%S',${CLOCK_SECONDS},'-${REVIEW_ALERT_DEDUPE_HOURS} hours'))`:'0';
  const used=`(SELECT count(*) FROM app_review_provider_use WHERE kind=?1 AND used_at>=${since})`;
  try {
    const [flags,inserted]=await run(binding,[
      binding.prepare(`SELECT ${dup} dup`).bind(...(input.kind==='alert'?[input.kind,input.key]:[])),
      binding.prepare(`INSERT INTO app_review_provider_use(kind,key,used_at) SELECT ?1,?2,${CLOCK} WHERE NOT ${dup} AND ${used}<${limit} RETURNING id`).bind(input.kind,input.key),
      binding.prepare(`DELETE FROM app_review_provider_use WHERE kind IN('lookup','alert') AND used_at<strftime('%Y-%m-%dT%H:%M:%S',${CLOCK_SECONDS},'-2 days')`),
    ]);
    if(inserted!.length===1)return {status:'reserved'};
    if(inserted!.length)throw new Error('Invalid provider reservation receipt');
    return {status:Number(flags![0]!.dup)?'duplicate':'limit'};
  }catch(error){throw new Error('Provider reservation unknown',{cause:error});}
}
