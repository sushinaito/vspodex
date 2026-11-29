import { currentQueryAbortSignal, orgChannelSlugSqlList } from '@tsukimi/db';
import { POSTGRES_TEXT_PROFILE, postgresTrigrams, postgresTrigramSimilarity, withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { NativeWebBinding, NativeWebOptions } from '@/lib/db/native-web-context';
import type {
  AdminChannelRow,
  AdminCollaboratorQueue,
  AdminExternalStreamerRow,
  AdminExternalStreamers,
  AdminOverviewCounts,
  AdminQuotaReport,
  AdminStatusCount,
  AdminStreamRow,
  CollabQueueRow,
  CollaboratorCountRow,
  CollaboratorReviewFilter,
  ExternalStreamerReviewFilter,
  MatchCandidate,
} from './page-queries';

type Value = string | number | null;
type Row = Record<string, unknown>;
interface Statement { sql: string; params?: Value[]; maxRows: number }

const encoder = new TextEncoder();
const REVIEW = ['pending', 'approved', 'rejected'] as const;
const STREAM = ['scheduled', 'live', 'ended'] as const;
/** Catalogue bounds shared with the worker's native collaborator matcher. */
const MAX_ROSTER = 512, MAX_EXTERNALS = 8192, MAX_ALIASES = 128;

const text = (value: unknown): string => {
  if (typeof value !== 'string') throw Error('Invalid admin page text');
  return value;
};
const optionalText = (value: unknown): string | null => (value === null ? null : text(value));
/** The source casts every count and sum to PostgreSQL `int`, which rejects anything wider. */
const int = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < -2147483648 || (value as number) > 2147483647) throw Error('Admin page integer out of range');
  return value as number;
};
const bool = (value: unknown): boolean => {
  if (value !== 0 && value !== 1) throw Error('Invalid admin page boolean');
  return value === 1;
};
const date = (value: unknown): Date => {
  const parsed = new Date(text(value));
  if (Number.isNaN(parsed.getTime())) throw Error('Invalid admin page timestamp');
  return parsed;
};
const member = <T extends string>(values: readonly T[], value: unknown): T => {
  if (!values.includes(value as T)) throw Error('Invalid admin page status');
  return value as T;
};
/** The source leaves group order to the planner; native rows follow the enum's declared order. */
function statusCounts<T extends string>(rows: Row[], order: readonly T[]): AdminStatusCount<T>[] {
  return rows.map(row => ({ status: member(order, row.status), count: int(row.count) }))
    .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
}

interface Named { id: string; label: string; fields: (string | null)[] }
/**
 * Exact `similarity()` over a small name catalogue. A name scores above zero
 * only when it shares a trigram with the needle, so the postings list finds
 * every candidate the source could rank and the shared PostgreSQL-pinned
 * scorer computes each float4 value. Equal scores, which the source orders
 * arbitrarily, fall back to id.
 */
function rankNames(entries: Named[], floor: number) {
  const fields: { owner: number; trigrams: string[] }[] = [], postings = new Map<string, number[]>();
  entries.forEach((entry, owner) => {
    for (const field of entry.fields) {
      if (field === null) continue;
      const trigrams = postgresTrigrams(field);
      if (trigrams.length === 0) continue;
      const position = fields.push({ owner, trigrams }) - 1;
      for (const trigram of trigrams) {
        const list = postings.get(trigram);
        if (list) list.push(position); else postings.set(trigram, [position]);
      }
    }
  });
  const memo = new Map<string, MatchCandidate[]>();
  return (name: string): MatchCandidate[] => {
    let top = memo.get(name);
    if (!top) {
      const needle = postgresTrigrams(name), seen = new Set<number>(), best = new Map<number, number>();
      for (const trigram of needle) {
        for (const position of postings.get(trigram) ?? []) {
          if (seen.has(position)) continue;
          seen.add(position);
          const field = fields[position]!, score = postgresTrigramSimilarity(field.trigrams, needle);
          if (score > (best.get(field.owner) ?? 0)) best.set(field.owner, score);
        }
      }
      top = [...best].filter(([, score]) => score > floor)
        .map(([owner, score]) => ({ id: entries[owner]!.id, label: entries[owner]!.label, score }))
        .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, 3);
      memo.set(name, top);
    }
    return top.map(candidate => ({ ...candidate }));
  };
}

/**
 * Native reads for the admin pages. Read-only, one batch per page, never
 * retried. Callers are the admin pages, which hold the session check.
 */
export function createD1AdminPageStore(binding: NativeWebBinding, options: Readonly<NativeWebOptions>) {
  async function read(statements: Statement[], maxBytes = 1048576): Promise<Row[][]> {
    const inputs = statements.map(statement => ({ sql: statement.sql, params: statement.params ?? [] }));
    if (encoder.encode(JSON.stringify(inputs)).length > 65536) throw Error('Admin page read input exceeds 64KiB');
    return withD1YouTubeCommit(5000, async () => {
      const receipts = await binding.batch(inputs.map(input => binding.prepare(input.sql).bind(...input.params)));
      if (!Array.isArray(receipts) || receipts.length !== statements.length
        || receipts.some((receipt, index) => receipt?.success !== true || !Array.isArray(receipt.results) || receipt.results.length > statements[index]!.maxRows
          || !Number.isSafeInteger(receipt.meta?.rows_read) || receipt.meta.rows_read < 0 || receipt.meta?.rows_written !== 0
          || !Number.isSafeInteger(receipt.meta?.size_after) || receipt.meta.size_after < 0)) throw Error('Invalid admin page read receipt');
      if (encoder.encode(JSON.stringify(receipts)).length > maxBytes) throw Error('Admin page read exceeds its byte bound');
      return receipts.map(receipt => receipt.results as Row[]);
    }, currentQueryAbortSignal());
  }

  return {
    async overviewCounts(): Promise<AdminOverviewCounts> {
      const [channels, streams] = await read([
        { sql: 'SELECT review_status AS status,count(*) AS count FROM public__channel INDEXED BY public__channel_review_status_idx GROUP BY review_status', maxRows: REVIEW.length },
        { sql: 'SELECT status AS status,count(*) AS count FROM public__stream INDEXED BY public__stream_status_scheduled_idx GROUP BY status', maxRows: STREAM.length },
      ]);
      return { channelCounts: statusCounts(channels!, REVIEW), streamCounts: statusCounts(streams!, STREAM) };
    },

    async channelRows(): Promise<AdminChannelRow[]> {
      const [rows] = await read([{ sql: `SELECT c.id AS id,c.slug AS slug,c.display_name AS displayName,c.review_status AS reviewStatus,c.is_active AS isActive,c.avatar_url AS avatarUrl,c.primary_platform AS primaryPlatform,c.created_at AS createdAt,l.platform_channel_id AS platformChannelId,l.platform_handle AS platformHandle
 FROM public__channel c INDEXED BY app_admin_channel_created LEFT JOIN public__channel_platform_link l ON l.channel_id=c.id
 ORDER BY c.created_at DESC,c.id DESC,l.id LIMIT 200`, maxRows: 200 }]);
      return rows!.map(row => ({ ...row, isActive: bool(row.isActive), createdAt: date(row.createdAt) })) as AdminChannelRow[];
    },

    async streamRows(): Promise<AdminStreamRow[]> {
      const [rows] = await read([{ sql: `SELECT s.id AS id,s.platform AS platform,s.platform_video_id AS platformVideoId,s.title AS title,s.status AS status,s.is_hidden AS isHidden,s.created_at AS createdAt,c.display_name AS channelDisplayName,c.slug AS channelSlug
 FROM public__stream s INDEXED BY public__stream_created_at_id_idx CROSS JOIN public__channel c ON c.id=s.channel_id
 ORDER BY s.created_at DESC,s.id DESC LIMIT 100`, maxRows: 100 }]);
      return rows!.map(row => ({ ...row, isHidden: bool(row.isHidden), createdAt: date(row.createdAt) })) as AdminStreamRow[];
    },

    async collaboratorQueue(status: CollaboratorReviewFilter): Promise<AdminCollaboratorQueue> {
      member(REVIEW, status);
      if (options.textProfile !== POSTGRES_TEXT_PROFILE.id) throw Error('Unverified admin text profile');
      // 'pending' is narrowed to roster-side review work, exactly as in the source. Both
      // indexes are partial, so each scope spells its index predicate literally.
      const queued = status === 'pending'
        ? { index: 'public__stream_collaborator_pending_idx', scope: "sc.review_status='pending' AND sc.matched_channel_id IS NULL AND sc.external_streamer_id IS NULL", params: [] }
        : { index: 'app_admin_collaborator_reviewed', scope: "sc.review_status<>'pending' AND sc.review_status=?1", params: [status] };
      const { scope, params } = queued, collaborators = `public__stream_collaborator sc INDEXED BY ${queued.index}`;
      // The name catalogues are only needed when the queue has rows to rank.
      const occupied = `EXISTS(SELECT 1 FROM ${collaborators} WHERE ${scope})`;
      const [queue, roster, externals, counts] = await read([
        { sql: `SELECT sc.id AS id,sc.raw_name AS rawName,sc.confidence AS confidence,sc.review_status AS reviewStatus,(sc.matched_channel_id IS NOT NULL) AS hasRosterMatch,(sc.external_streamer_id IS NOT NULL) AS hasExternalMatch,s.id AS streamId,s.platform_video_id AS videoId,s.platform AS streamPlatform,s.title AS streamTitle,c.display_name AS hostName
 FROM ${collaborators} CROSS JOIN public__stream s ON s.id=sc.stream_id CROSS JOIN public__channel c ON c.id=s.channel_id
 WHERE ${scope} ORDER BY sc.created_at DESC,sc.id DESC LIMIT 200`, params, maxRows: 200 },
        { sql: `SELECT c.id AS id,c.display_name AS display_name,c.slug AS slug,c.x_handle AS x_handle,c.aliases AS aliases
 FROM public__channel c INDEXED BY public__channel_review_status_idx
 WHERE c.review_status='approved' AND c.is_active=1 AND c.slug NOT IN ${orgChannelSlugSqlList()} AND ${occupied} LIMIT ${MAX_ROSTER + 1}`, params, maxRows: MAX_ROSTER + 1 },
        { sql: `SELECT e.id AS id,e.display_name AS display_name,e.raw_name AS raw_name,e.platform_handle AS platform_handle,e.review_status AS review_status
 FROM public__external_streamer e WHERE ${occupied} LIMIT ${MAX_EXTERNALS + 1}`, params, maxRows: MAX_EXTERNALS + 1 },
        // Tab badges cover the whole table, as the source aggregate does: one ungrouped pass over its narrow rows.
        { sql: `SELECT ${REVIEW.map(review => `sum(review_status='${review}') AS ${review}_total,sum(review_status='${review}' AND matched_channel_id IS NULL AND external_streamer_id IS NULL) AS ${review}_open`).join(',')} FROM public__stream_collaborator NOT INDEXED`, maxRows: 1 },
      ], 4194304);
      if (roster!.length > MAX_ROSTER || externals!.length > MAX_EXTERNALS) throw Error('Admin collaborator catalogue bound exceeded');
      const rankRoster = rankNames(roster!.map(row => {
        const aliases: unknown = row.aliases === null ? [] : JSON.parse(text(row.aliases));
        if (!Array.isArray(aliases) || aliases.length > MAX_ALIASES) throw Error('Invalid admin channel aliases');
        const handle = optionalText(row.x_handle);
        return { id: text(row.id), label: text(row.display_name),
          fields: [text(row.display_name), text(row.slug), handle === null ? null : handle.replace(/^@/, ''), ...aliases.map(optionalText)] };
      }), 0);
      const rankExternal = rankNames(externals!.map(row => {
        const name = optionalText(row.display_name), raw = text(row.raw_name), handle = optionalText(row.platform_handle), review = member(REVIEW, row.review_status);
        return { id: text(row.id), label: (name ?? raw) + (handle === null ? '' : ` (@${handle})`) + (review === 'approved' ? '' : ` [${review}]`),
          fields: [name ?? '', raw, handle] };
      }), 0.2);
      const rows = queue!.map(row => {
        const name = text(row.rawName);
        return { ...row, hasRosterMatch: bool(row.hasRosterMatch), hasExternalMatch: bool(row.hasExternalMatch),
          rosterCandidates: rankRoster(name), externalCandidates: rankExternal(name) };
      }) as CollabQueueRow[];
      if (counts!.length !== 1) throw Error('Invalid admin collaborator counts');
      // A status with no rows has no group in the source; sums over an empty table are NULL.
      const countsRows: CollaboratorCountRow[] = REVIEW
        .map(review => ({ status: review, pending_unmatched: int(counts![0]![`${review}_open`] ?? 0), total: int(counts![0]![`${review}_total`] ?? 0) }))
        .filter(row => row.total > 0);
      return { rows, countsRows };
    },

    async externalStreamers(status: ExternalStreamerReviewFilter): Promise<AdminExternalStreamers> {
      if (status !== 'all') member(REVIEW, status);
      const columns = 'e.id AS id,e.raw_name AS rawName,e.display_name AS displayName,e.platform AS platform,e.channel_url AS channelUrl,e.platform_handle AS platformHandle,e.platform_channel_id AS platformChannelId,e.avatar_url AS avatarUrl,e.review_status AS reviewStatus,e.created_at AS createdAt,e.first_seen_stream_id AS firstSeenStreamId,s.platform_video_id AS firstSeenVideoId,s.platform AS firstSeenPlatform,s.title AS firstSeenTitle,c.display_name AS firstSeenHost,(SELECT count(*) FROM public__stream_collaborator sc WHERE sc.external_streamer_id=e.id) AS mentionCount';
      const context = 'LEFT JOIN public__stream s ON s.id=e.first_seen_stream_id LEFT JOIN public__channel c ON c.id=s.channel_id';
      // The newest 200 overall are among the newest 200 of each status, which the (review_status,created_at) index serves.
      const newest = (review: string) => `SELECT * FROM(SELECT id,created_at FROM public__external_streamer INDEXED BY public__external_streamer_review_idx WHERE review_status='${review}' ORDER BY created_at DESC,id DESC LIMIT 200)`;
      const [found, counts] = await read([
        status === 'all'
          ? { sql: `WITH top AS(SELECT id FROM(${REVIEW.map(newest).join(' UNION ALL ')}) ORDER BY created_at DESC,id DESC LIMIT 200)
 SELECT ${columns} FROM top CROSS JOIN public__external_streamer e ON e.id=top.id ${context} ORDER BY e.created_at DESC,e.id DESC`, maxRows: 200 }
          : { sql: `SELECT ${columns} FROM public__external_streamer e INDEXED BY public__external_streamer_review_idx ${context}
 WHERE e.review_status=?1 ORDER BY e.created_at DESC,e.id DESC LIMIT 200`, params: [status], maxRows: 200 },
        { sql: 'SELECT review_status AS status,count(*) AS count FROM public__external_streamer INDEXED BY public__external_streamer_review_idx GROUP BY review_status', maxRows: REVIEW.length },
      ]);
      const rows = found!.map(row => ({ ...row, createdAt: date(row.createdAt), mentionCount: int(row.mentionCount) })) as AdminExternalStreamerRow[];
      return { rows, counts: statusCounts(counts!, REVIEW) };
    },

    /** `today` is the caller's Pacific quota day; this never asks the database for a date. */
    async quotaReport(today: string): Promise<AdminQuotaReport> {
      const day = typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today) ? Date.parse(`${today}T00:00:00Z`) : NaN;
      if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== today) throw Error('Invalid quota day');
      const since = new Date(day - 6 * 86400000).toISOString().slice(0, 10);
      const [keys, days] = await read([
        { sql: 'SELECT api_key_suffix AS apiKeySuffix,units_used AS unitsUsed,calls_count AS callsCount FROM public__youtube_quota_report WHERE usage_date=?1 ORDER BY units_used DESC,api_key_suffix', params: [today], maxRows: 4096 },
        { sql: 'SELECT usage_date AS "date",sum(units_used) AS total_units,sum(calls_count) AS total_calls FROM public__youtube_quota_report WHERE usage_date>=?1 GROUP BY usage_date ORDER BY usage_date DESC', params: [since], maxRows: 4096 },
      ]);
      return {
        todayRows: keys!.map(row => ({ apiKeySuffix: text(row.apiKeySuffix), unitsUsed: int(row.unitsUsed), callsCount: int(row.callsCount) })),
        trend: days!.map(row => ({ date: text(row.date), total_units: int(row.total_units), total_calls: int(row.total_calls) })),
      };
    },
  };
}
