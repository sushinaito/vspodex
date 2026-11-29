import { POSTGRES_TEXT_PROFILE } from '@tsukimi/db/d1';
import { createD1CollaboratorMaintenanceStore } from '../d1-collaborator-maintenance';
import {
  COMMAND_PAGE_BYTES, boundedWalkSql, readRows, utf8Bytes, uuid, writeBatch, type CommandBinding,
} from './d1-receipt';
import type { BackfillEventHit, BackfillPlan, BackfillStream, EventBackfillStore } from './event-backfill-store';

const PAGE_ROWS = 5000;
const MAX_TAGS = 64;
const MAX_MEMBERS = 1001;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const clock = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const stamp = (value: Date) => value.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');

// Newest first over the (created_at, id) index; `grouped` and the classified
// game are primary-key probes. One pass, no per-stream query afterwards. The
// row-value cursor is a range bound on that index, so a page never re-reads
// the rows before it.
const COLUMNS = ['id', 'channel_id', 'created_at', 'start_at', 'title', 'is_hidden', 'grouped', 'game'] as const;
const loadSql = (continued: boolean) => `WITH page AS MATERIALIZED(
    SELECT s.id,s.channel_id,s.created_at,coalesce(s.actual_start_at,s.scheduled_start_at,s.created_at) AS start_at,s.title,s.is_hidden,
      EXISTS(SELECT 1 FROM public__stream_event_stream m WHERE m.stream_id=s.id) AS grouped,
      (SELECT k.game_canonical FROM public__stream_classification k WHERE k.stream_id=s.id) AS game
    FROM public__stream s INDEXED BY public__stream_created_at_id_idx
    ${continued ? 'WHERE (s.created_at,s.id)<(?1,?2)' : 'WHERE ?1 IS NULL AND ?2 IS NULL'}
    ORDER BY s.created_at DESC,s.id DESC LIMIT ?4)
  ${boundedWalkSql(`SELECT *,length(CAST(json_object(${COLUMNS.map((c) => `'${c}',${c}`).join(',')}) AS BLOB))+1 AS cost FROM page`,
    COLUMNS, 'title', '?3', 'created_at DESC,id DESC')}`;
const members = 'FROM public__stream_event_stream m JOIN public__stream s ON s.id=m.stream_id WHERE m.event_id=';
// One round trip per tagged target: its membership, its host's name forms and
// every existing event for the tags it could join, with the two counts the
// host-dominance ceiling needs.
const planSql = `SELECT json_object(
    'memberOf',(SELECT m.event_id FROM public__stream_event_stream m WHERE m.stream_id=?1),
    'host',(SELECT json_object('displayName',c.display_name,'aliases',json(c.aliases)) FROM public__channel c WHERE c.id=?2),
    'events',json((SELECT coalesce(json_group_array(json_object('tag',e.event_tag,'id',e.id,
      'total',(SELECT count(*) ${members}e.id),'fromHost',(SELECT count(*) ${members}e.id AND s.channel_id=?2))),'[]')
      FROM json_each(?3) t CROSS JOIN public__stream_event e ON e.event_tag=t.value))) AS value`;
const attachSql = 'INSERT INTO public__stream_event_stream(stream_id,event_id,added_reason) VALUES(?1,?2,?3) ON CONFLICT(stream_id) DO NOTHING';
// Same window rule as recomputeEventTiming: earliest start; an end only once
// every member has ended.
const timingSql = `UPDATE public__stream_event SET
    starts_at=(SELECT min(coalesce(s.actual_start_at,s.scheduled_start_at,s.created_at)) ${members}?1),
    ends_at=(SELECT CASE WHEN min(s.status='ended')=1 THEN max(coalesce(s.actual_end_at,s.scheduled_start_at,s.created_at)) END ${members}?1),
    updated_at=${clock} WHERE id=?1`;
// The slug is chosen inside the statement that inserts it (base, base-2 …
// base-999, else the timestamp fallback), so two writers cannot pick the same.
// The numbered search only runs when the base is taken.
const taken = (slug: string) => `EXISTS(SELECT 1 FROM public__stream_event e WHERE e.slug=${slug})`;
const createSql = `INSERT INTO public__stream_event(id,slug,title,event_tag,detection_method,starts_at,ends_at)
  SELECT ?1,coalesce(CASE WHEN NOT ${taken('?2')} THEN ?2 END,
      (WITH RECURSIVE numbers(n) AS(SELECT 2 UNION ALL SELECT n+1 FROM numbers WHERE n<999)
        SELECT ?2||'-'||n FROM numbers WHERE NOT ${taken("?2||'-'||n")} ORDER BY n LIMIT 1),
      ?2||'-'||?3),
    ?4,?5,?6,?7,NULL`;
const createMembersSql = `INSERT INTO public__stream_event_stream(stream_id,event_id,added_reason)
  SELECT value,?1,?2 FROM json_each(?3) WHERE true ORDER BY CAST(key AS INTEGER) ON CONFLICT(stream_id) DO NOTHING`;

function boundedText(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || utf8Bytes(value) > max) throw new Error('Invalid event backfill text');
  return value;
}

/** Native storage for `detect-events`. Construction performs no I/O. */
export function createD1EventBackfillStore(
  binding: CommandBinding,
  options: { textProfile: string; limits?: { pageRows?: number; pageBytes?: number } },
): EventBackfillStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function'
    || options?.textProfile !== POSTGRES_TEXT_PROFILE.id) throw new Error('Invalid event backfill store configuration');
  const bound = (value: number | undefined, max: number) => {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > max)) throw new Error('Invalid event backfill page bound');
    return value ?? max;
  };
  const pageRows = bound(options.limits?.pageRows, PAGE_ROWS), pageBytes = bound(options.limits?.pageBytes, COMMAND_PAGE_BYTES);
  const maintenance = createD1CollaboratorMaintenanceStore(binding, options);

  return {
    eventBackfillStorage: 'd1',
    sweepCollabOverlapEvents: () => maintenance.sweepCollabOverlapEvents(),
    async loadStreams(visit, signal) {
      let cursor: [string, string] | [null, null] = [null, null];
      for (;;) {
        const rows = await readRows(binding, loadSql(cursor[0] !== null), [cursor[0], cursor[1], pageBytes, pageRows], { maxRows: pageRows, maxBytes: pageBytes, signal });
        if (!rows.length) return;
        visit(rows.map((row): BackfillStream => {
          if (typeof row.created_at !== 'string' || !STAMP.test(row.created_at) || typeof row.start_at !== 'string' || !STAMP.test(row.start_at)
            || typeof row.title !== 'string' || (row.is_hidden !== 0 && row.is_hidden !== 1) || (row.grouped !== 0 && row.grouped !== 1)
            || (row.game !== null && typeof row.game !== 'string')) throw new Error('Invalid event backfill stream');
          return { id: uuid(row.id), channelId: uuid(row.channel_id), createdAt: row.created_at, startAt: row.start_at, title: row.title,
            hidden: row.is_hidden === 1, grouped: row.grouped === 1, gameCanonical: row.game };
        }));
        const last = rows[rows.length - 1]!;
        cursor = [last.created_at as string, last.id as string];
      }
    },
    async plan(target, eventTags) {
      uuid(target.id); uuid(target.channelId);
      const tags = [...new Set(eventTags)];
      if (tags.length > MAX_TAGS) throw new Error('Event backfill tag bound exceeded');
      for (const tag of tags) boundedText(tag, 1024);
      const rows = await readRows(binding, planSql, [target.id, target.channelId, JSON.stringify(tags)], { maxRows: 1, maxBytes: 262144 });
      if (rows.length !== 1 || typeof rows[0]!.value !== 'string') throw new Error('Invalid event backfill plan');
      const value = JSON.parse(rows[0]!.value) as {
        memberOf: unknown; host: { displayName: unknown; aliases: unknown } | null; events: unknown;
      };
      if (value.memberOf !== null) uuid(value.memberOf);
      const events = new Map<string, BackfillEventHit>();
      if (!Array.isArray(value.events) || value.events.length > tags.length) throw new Error('Invalid event backfill plan');
      for (const hit of value.events as Array<Record<string, unknown>>) {
        const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
        if (typeof hit.tag !== 'string' || !tags.includes(hit.tag) || events.has(hit.tag) || !count(hit.total) || !count(hit.fromHost)
          || (hit.fromHost as number) > (hit.total as number)) throw new Error('Invalid event backfill plan');
        events.set(hit.tag, { id: uuid(hit.id), total: hit.total as number, fromHost: hit.fromHost as number });
      }
      let host: BackfillPlan['host'] = null;
      if (value.host) {
        const aliases = value.host.aliases;
        if ((value.host.displayName !== null && typeof value.host.displayName !== 'string')
          || (aliases !== null && (!Array.isArray(aliases) || aliases.some((a) => a !== null && typeof a !== 'string')))) throw new Error('Invalid event backfill host');
        host = { displayName: value.host.displayName as string | null, aliases: aliases === null ? null : (aliases as Array<string | null>).filter((a): a is string => a !== null) };
      }
      return { memberOf: value.memberOf as string | null, host, events };
    },
    async attach(eventId, streamId, reason) {
      uuid(eventId); uuid(streamId); boundedText(reason, 2048);
      await writeBatch(binding, [
        { sql: attachSql, params: [streamId, eventId, reason] },
        { sql: timingSql, params: [eventId] },
      ]);
    },
    async create(event, memberIds, reason) {
      uuid(event.id); boundedText(event.slugBase, 512); boundedText(event.title, 2048); boundedText(event.eventTag, 1024); boundedText(reason, 2048);
      if ((event.method !== 'hashtag' && event.method !== 'bracket') || !(event.startsAt instanceof Date) || !Number.isFinite(event.startsAt.valueOf())
        || !Number.isSafeInteger(event.fallbackSuffix) || !memberIds.length || memberIds.length > MAX_MEMBERS
        || new Set(memberIds.map(uuid)).size !== memberIds.length) throw new Error('Invalid event backfill command');
      await writeBatch(binding, [
        { sql: createSql, params: [event.id, event.slugBase, event.fallbackSuffix, event.title, event.eventTag, event.method, stamp(event.startsAt)] },
        { sql: createMembersSql, params: [event.id, reason, JSON.stringify(memberIds)] },
        { sql: timingSql, params: [event.id] },
      ]);
    },
  };
}
