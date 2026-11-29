import { CO_BROADCAST_WINDOW_SECONDS, streamCollaboratorSourceSql } from '@tsukimi/db';
import { POSTGRES_TEXT_PROFILE } from '@tsukimi/db/d1';
import { createD1ReverseMentionStore } from '../d1-reverse-mentions';
import {
  COMMAND_PAGE_BYTES, UUID, boundedPageSql, readRows, uuid, writeBatch,
  type CommandBinding, type CommandRow,
} from './d1-receipt';
import type {
  PhantomCleanupStore, PhantomLane, RegexLaneCandidate, RegexLaneText, ReverseLaneCandidate, ReverseLaneSource,
} from './phantom-cleanup-store';

const CANDIDATE_PAGE = 5000;
const ID_CHUNK = 500;
const DELETE_MAX = 500;
const STATUSES = new Set(['pending', 'approved', 'rejected']);

// The lane predicates are the shared provenance policy, not a second copy.
// PostgreSQL spells the regex lane's name shape as a regular expression,
// which SQLite lacks; the first alternative (UC + 20-24 characters) is a
// subset of the second, so the whole pattern is "3-30 characters from this
// class". If the policy text ever changes, refuse to guess.
const POSTGRES_SHAPE = "sc.raw_name ~ '^(UC[A-Za-z0-9_-]{20,24}|[A-Za-z0-9._-]{3,30})$'";
const NATIVE_SHAPE = "(length(sc.raw_name) BETWEEN 3 AND 30 AND sc.raw_name NOT GLOB '*[^A-Za-z0-9._-]*')";
const NAME_SHAPE = /^[A-Za-z0-9._-]{3,30}$/;
function regexLanePredicate(): string {
  const policy = streamCollaboratorSourceSql('regex');
  if (policy.split(POSTGRES_SHAPE).length !== 2 || policy.includes('?')) throw new Error('Regex collaborator provenance policy changed');
  return policy.replace(POSTGRES_SHAPE, NATIVE_SHAPE);
}
function reverseLanePredicate(): string {
  const policy = streamCollaboratorSourceSql('reverse_mention');
  if (policy.includes('~') || policy.includes('?')) throw new Error('Reverse-mention collaborator provenance policy changed');
  return policy;
}

const anchor = 'coalesce(s.actual_start_at,s.scheduled_start_at,s.created_at)';
// EXTRACT(EPOCH FROM ts)::bigint rounds half away from zero; timestamps are
// fixed-width UTC text with six fractional digits.
const epoch = `(unixepoch(substr(${anchor},1,19)||'Z')+CASE WHEN CAST(substr(${anchor},21,6) AS INTEGER)>500000 OR (unixepoch(substr(${anchor},1,19)||'Z')>=0 AND CAST(substr(${anchor},21,6) AS INTEGER)=500000) THEN 1 ELSE 0 END)`;
const stamp = (seconds: string, fraction: string) => `(strftime('%Y-%m-%dT%H:%M:%S',${seconds},'unixepoch')||'${fraction}')`;
const after = '(?1 IS NULL OR sc.created_at>?1 OR (sc.created_at=?1 AND sc.id>?2))';

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid phantom cleanup text');
  return value;
}
function total(row: CommandRow | undefined, returned: number): number {
  const n = row?.total;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < returned) throw new Error('Invalid phantom cleanup page total');
  return n;
}

export interface PhantomCleanupOptions {
  textProfile: string;
  /** Page sizes, lowered only to exercise paging on small fixtures. They can
   * never be raised above the production bounds. */
  limits?: { candidatePage?: number; idChunk?: number; pageBytes?: number };
}

/** Native storage for `cleanup-phantom-collabs`. Construction performs no I/O.
 * There is no retry, no cache and no PostgreSQL fallback behind any method. */
export function createD1PhantomCleanupStore(binding: CommandBinding, options: PhantomCleanupOptions): PhantomCleanupStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function'
    || options?.textProfile !== POSTGRES_TEXT_PROFILE.id) throw new Error('Invalid phantom cleanup store configuration');
  const bound = (value: number | undefined, max: number) => {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > max)) throw new Error('Invalid phantom cleanup page bound');
    return value ?? max;
  };
  const candidatePage = bound(options.limits?.candidatePage, CANDIDATE_PAGE);
  const idChunk = bound(options.limits?.idChunk, ID_CHUNK);
  const pageBytes = bound(options.limits?.pageBytes, COMMAND_PAGE_BYTES);
  const regexLane = regexLanePredicate(), reverseLane = reverseLanePredicate();
  const roster = createD1ReverseMentionStore(binding, options);

  /** Oldest-first keyset pages of one lane, without any stream text. */
  async function candidates(sql: string, limit: number | null): Promise<CommandRow[]> {
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('Invalid phantom cleanup limit');
    const out: CommandRow[] = [];
    let cursor: [string, string] | [null, null] = [null, null];
    for (;;) {
      const size = Math.min(candidatePage, limit === null ? candidatePage : limit - out.length);
      if (size < 1) break;
      const rows = await readRows(binding, sql, [cursor[0], cursor[1], size], { maxRows: size });
      for (const row of rows) {
        if (typeof row.created_at !== 'string' || row.created_at.length !== 27) throw new Error('Invalid phantom cleanup candidate');
        uuid(row.id); uuid(row.stream_id);
      }
      out.push(...rows);
      if (rows.length < size) break;
      const last = rows[rows.length - 1]!;
      cursor = [last.created_at as string, last.id as string];
    }
    return out;
  }

  const regexCandidateSql = `WITH page AS MATERIALIZED(
      SELECT sc.id,sc.stream_id,sc.raw_name,sc.review_status,sc.created_at FROM public__stream_collaborator sc
      WHERE ${regexLane} AND ${after} ORDER BY sc.created_at,sc.id LIMIT ?3)
    SELECT p.id,p.stream_id,p.raw_name,p.review_status,p.created_at,
      instr(lower(s.title||char(10)||coalesce(s.description,'')),lower(p.raw_name))>0 AS name_present
    FROM page p CROSS JOIN public__stream s ON s.id=p.stream_id CROSS JOIN public__channel c ON c.id=s.channel_id
    ORDER BY p.created_at,p.id`;
  const reverseCandidateSql = `SELECT sc.id,sc.stream_id,s.channel_id AS target_channel_id,sc.matched_channel_id,${epoch} AS anchor_epoch,sc.created_at
    FROM public__stream_collaborator sc JOIN public__stream s ON s.id=sc.stream_id JOIN public__channel c ON c.id=sc.matched_channel_id
    WHERE s.status='ended' AND ${reverseLane} AND ${after} ORDER BY sc.created_at,sc.id LIMIT ?3`;
  const textSql = `WITH costed AS MATERIALIZED(
      SELECT s.id,s.title,coalesce(s.description,'') AS description,c.slug AS host_slug,c.display_name AS host_display_name,
        length(CAST(json_object('id',s.id,'title',s.title,'description',coalesce(s.description,''),'host_slug',c.slug,'host_display_name',c.display_name,'total',0) AS BLOB))+1 AS cost
      FROM json_each(?1) w CROSS JOIN public__stream s ON s.id=w.value CROSS JOIN public__channel c ON c.id=s.channel_id
      WHERE (?2 IS NULL OR s.id>?2)),
    ${boundedPageSql('costed', ['id', 'title', 'description', 'host_slug', 'host_display_name'], 'title', '?3')}`;
  const sourceSql = `WITH anchors AS MATERIALIZED(
      SELECT json_extract(value,'$[0]') AS channel_id,CAST(json_extract(value,'$[1]') AS INTEGER) AS anchor_epoch FROM json_each(?1)),
    hits AS MATERIALIZED(
      SELECT DISTINCT s.id FROM anchors a CROSS JOIN public__stream s INDEXED BY app_worker_stream_channel_anchor
        ON s.channel_id=a.channel_id AND ${anchor} BETWEEN ${stamp(`a.anchor_epoch-${CO_BROADCAST_WINDOW_SECONDS + 1}`, '.000000Z')} AND ${stamp(`a.anchor_epoch+${CO_BROADCAST_WINDOW_SECONDS + 1}`, '.999999Z')}
      WHERE abs(${epoch}-a.anchor_epoch)<=${CO_BROADCAST_WINDOW_SECONDS} AND (?2 IS NULL OR s.id>?2)),
    costed AS MATERIALIZED(
      SELECT s.id,s.channel_id,s.title,s.description,${epoch} AS anchor_epoch,
        length(CAST(json_object('id',s.id,'channel_id',s.channel_id,'title',s.title,'description',s.description,'anchor_epoch',${epoch},'total',0) AS BLOB))+1 AS cost
      FROM hits h CROSS JOIN public__stream s ON s.id=h.id),
    ${boundedPageSql('costed', ['id', 'channel_id', 'title', 'description', 'anchor_epoch'], 'title', '?3')}`;
  const guard: Record<PhantomLane, string> = {
    regex: `SELECT sc.id FROM json_each(?1) w CROSS JOIN public__stream_collaborator sc ON sc.id=w.value WHERE ${regexLane}`,
    reverse_mention: `SELECT sc.id FROM json_each(?1) w CROSS JOIN public__stream_collaborator sc ON sc.id=w.value
      JOIN public__stream s ON s.id=sc.stream_id JOIN public__channel c ON c.id=sc.matched_channel_id WHERE s.status='ended' AND ${reverseLane}`,
  };

  /** Byte-bounded pages over one id chunk; `visit` sees each page once. */
  async function pages(sql: string, payload: string, visit: (rows: CommandRow[]) => void): Promise<void> {
    let cursor: string | null = null;
    for (;;) {
      const rows = await readRows(binding, sql, [payload, cursor, pageBytes], { maxRows: 5000 });
      if (!rows.length) return;
      const remaining = total(rows[0], rows.length);
      for (const row of rows) { uuid(row.id); text(row.title); }
      visit(rows);
      if (rows.length >= remaining) return;
      cursor = rows[rows.length - 1]!.id as string;
    }
  }

  return {
    phantomCleanupStorage: 'd1',
    async regexCandidates(limit) {
      return (await candidates(regexCandidateSql, limit)).map((row): RegexLaneCandidate => {
        if (typeof row.raw_name !== 'string' || !NAME_SHAPE.test(row.raw_name) || typeof row.review_status !== 'string'
          || !STATUSES.has(row.review_status) || (row.name_present !== 0 && row.name_present !== 1)) throw new Error('Invalid regex-lane candidate');
        return { id: row.id as string, streamId: row.stream_id as string, rawName: row.raw_name,
          reviewStatus: row.review_status as RegexLaneCandidate['reviewStatus'], namePresent: row.name_present === 1 };
      });
    },
    async regexTexts(streamIds, visit) {
      const ids = [...new Set(streamIds.map(uuid))].sort();
      for (let start = 0; start < ids.length; start += idChunk) {
        await pages(textSql, JSON.stringify(ids.slice(start, start + idChunk)), (rows) => visit(rows.map((row): RegexLaneText => {
          if (row.host_display_name !== null && typeof row.host_display_name !== 'string') throw new Error('Invalid regex-lane host');
          return { streamId: row.id as string, title: text(row.title), description: text(row.description),
            hostSlug: text(row.host_slug), hostDisplayName: row.host_display_name };
        })));
      }
    },
    async reverseCandidates(limit) {
      return (await candidates(reverseCandidateSql, limit)).map((row): ReverseLaneCandidate => {
        if (typeof row.anchor_epoch !== 'number' || !Number.isSafeInteger(row.anchor_epoch)) throw new Error('Invalid reverse-lane candidate');
        return { id: row.id as string, streamId: row.stream_id as string, targetChannelId: uuid(row.target_channel_id),
          matchedChannelId: uuid(row.matched_channel_id), anchorEpoch: row.anchor_epoch };
      });
    },
    async reverseSources(anchors, visit) {
      const pairs = new Map<string, [string, number]>();
      for (const a of anchors) {
        if (!UUID.test(a.channelId) || !Number.isSafeInteger(a.anchorEpoch)) throw new Error('Invalid reverse-lane anchor');
        pairs.set(a.channelId + '|' + a.anchorEpoch, [a.channelId, a.anchorEpoch]);
      }
      const list = [...pairs.values()], seen = new Set<string>();
      for (let start = 0; start < list.length; start += idChunk) {
        await pages(sourceSql, JSON.stringify(list.slice(start, start + idChunk)), (rows) => {
          // A stream inside the windows of anchors in two chunks is one source.
          const fresh = rows.filter((row) => !seen.has(row.id as string));
          for (const row of fresh) seen.add(row.id as string);
          visit(fresh.map((row): ReverseLaneSource => {
            if ((row.description !== null && typeof row.description !== 'string')
              || typeof row.anchor_epoch !== 'number' || !Number.isSafeInteger(row.anchor_epoch)) throw new Error('Invalid reverse-lane source');
            return { id: row.id as string, channelId: uuid(row.channel_id), title: text(row.title),
              description: row.description, anchorEpoch: row.anchor_epoch };
          }));
        });
      }
    },
    async hostTokens() {
      return roster.loadHostTokens();
    },
    async deletePhantoms(lane, ids) {
      if (!Object.hasOwn(guard, lane) || !ids.length || ids.length > DELETE_MAX) throw new Error('Invalid phantom delete batch');
      const wanted = new Set(ids.map(uuid));
      if (wanted.size !== ids.length) throw new Error('Invalid phantom delete batch');
      // One statement, one batch: either every still-eligible row is gone or
      // none is. The lane guard keeps a row an admin re-pointed or rejected
      // after the audit read out of reach.
      const [result] = await writeBatch(binding, [{
        sql: `DELETE FROM public__stream_collaborator WHERE id IN(${guard[lane]}) RETURNING id`,
        params: [JSON.stringify([...wanted])], maxRows: ids.length,
      }]);
      const deleted = result!.results.map((row) => uuid(row.id));
      if (new Set(deleted).size !== deleted.length || deleted.some((id) => !wanted.has(id))) throw new Error('Unknown phantom delete acknowledgement; do not retry');
      return deleted.length;
    },
  };
}
