import { ARCHIVE_DURATION_BOUNDS, ARCHIVE_RANGE_DAYS, EMPTY_FACET_COUNTS, type ArchiveDuration, type ArchiveFlag, type ArchiveFilterState, type CategoryFacetCounts, type CategoryFacetMember } from './archive-filters';
import { getTableColumns } from 'drizzle-orm';
import { summarizePollFreshness } from './poll-freshness';
import { currentQueryAbortSignal } from '@tsukimi/db';
import { withD1YouTubeCommit, postgresIlikeGlob, postgresLower, postgresLowerSql, channel as nativeChannel } from '@tsukimi/db/d1';
import type { NativeWebBinding } from '@/lib/db/native-web-context';
import { getSubtitleKeySets } from '@/lib/subtitles/queries';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { rowToCard, type StreamCardRow } from './card-projection';
import { getGameFilterLabel } from './game-filters';
import { isTypeCategory, resolveCategoryStreamTypes } from './categories';
import type { StreamReadStore } from './read-store';
type Params = Array<string | number | null>;
type Row = Record<string, string | number | null>;
type FacetRow = Row & {
    slug: string;
    displayName: string;
    avatarUrl: string | null;
    country: string | null;
};
type ExternalWatch = NonNullable<Awaited<ReturnType<StreamReadStore['getExternalStreamByPlatformId']>>>;
type ExternalRow = Omit<ExternalWatch, 'kind' | 'external' | 'title' | 'scheduledStartAt' | 'actualStartAt' | 'actualEndAt' | 'expiresAt'> & {
    title: string | null;
    scheduledStartAt: string | null;
    actualStartAt: string | null;
    actualEndAt: string | null;
    expiresAt: string;
    externalId: string;
    displayName: string | null;
    rawName: string;
    avatarUrl: string | null;
    channelUrl: string | null;
    platformHandle: string | null;
    platformChannelId: string | null;
};
const text = new TextEncoder();
const stamp = (date: Date) => date.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
const date = (v: unknown) => v == null ? null : new Date(String(v));
const placeholder = "(s.platform<>'twitch' OR s.platform_video_id NOT GLOB 'schedule:*')";
const visible = `s.is_hidden=false AND c.is_active=1 AND c.review_status='approved' AND ${placeholder}`;
const visibleArchive = `${visible} AND s.has_archive=true`;
const archive = `${visibleArchive} AND s.status='ended' AND s.actual_end_at IS NOT NULL`;
const joins = 'FROM public__stream s JOIN public__channel c ON c.id=s.channel_id LEFT JOIN public__stream_classification k ON k.stream_id=s.id';
// Pin the existing partial end-time index: SQLite otherwise prefers status then sorts the entire archive.
const archiveJoins = joins.replace('public__stream s', 'public__stream s INDEXED BY public__stream_ended_archive_visible_idx');
const projection = `s.id,s.platform,s.platform_video_id AS platformVideoId,s.title,s.status,s.scheduled_start_at AS scheduledStartAt,s.actual_start_at AS actualStartAt,s.actual_end_at AS actualEndAt,s.thumbnail_url AS thumbnailUrl,s.concurrent_viewers AS concurrentViewers,s.topic_slug AS topicSlug,k.stream_type AS streamType,k.game_canonical AS gameCanonical,k.resolved_topic_slug AS resolvedTopicSlug,k.classified_at AS classifiedAt,c.id AS channelId,c.slug AS channelSlug,c.display_name AS channelDisplayName,c.avatar_url AS channelAvatarUrl,c.accent_color AS channelAccentColor,c.country AS channelCountry,(s.is_members_only+2*(s.archive_unavailable_at IS NOT NULL)) AS av`;
const liveOrder = "(s.status='live') DESC,s.concurrent_viewers DESC NULLS FIRST,s.scheduled_start_at ASC NULLS LAST,s.actual_start_at ASC NULLS LAST";
// `av` is a bit set of availability flags. Bit 0 (1) is members-only; bit 1 (2) is archive_unavailable_at IS NOT NULL
// (D1-only DDL: the archive was made private or removed on YouTube). Other bits are ignored. rowToCard builds an explicit
// object, so `av` itself never reaches a card, and each flag is added only when true: unflagged cards keep the exact
// frozen PostgreSQL shape.
const card = (r: Row) => {
    const c = rowToCard({ ...r, scheduledStartAt: date(r.scheduledStartAt), actualStartAt: date(r.actualStartAt), actualEndAt: date(r.actualEndAt), classifiedAt: date(r.classifiedAt) } as Parameters<typeof rowToCard>[0]);
    const av = Number(r.av ?? 0);
    return { ...c, ...((av & 1) === 1 ? { isMembersOnly: true } : {}), ...((av & 2) === 2 ? { archiveUnavailable: true } : {}) };
};
async function flags(cards: StreamCardRow[]) {
    if (!cards.length)
        return cards;
    const keys = await getSubtitleKeySets(), tracks = new Set(keys.tracks), jobs = new Set(keys.jobs);
    // A members-only stream gets no subtitle badge (its track endpoint refuses members-only rows), and neither does an
    // unavailable archive (its video no longer plays).
    return cards.map(c => c.isMembersOnly === true || c.archiveUnavailable === true ? c : tracks.has(`${c.platform}:${c.platformVideoId}`) ? { ...c, hasSubtitles: true } : jobs.has(`${c.platform}:${c.platformVideoId}`) ? { ...c, hasSubtitlesPending: true } : c);
}
function category(value: string, p: Params): string {
    const bind = (v: string) => { p.push(v); return '?'; };
    const escaped = (v: string) => v.replace(/[\\%_]/g, c => '\\' + c);
    // Hosted D1 limits each LIKE/GLOB pattern to 50 bytes, including case classes.
    // A bounded prefix is only a candidate filter; the exact pinned fold below
    // keeps the complete literal. CASE evaluates the expensive residual only
    // for candidates, preserving the short-pattern path for normal categories.
    const literal = (column: string, value: string, contains = false) => {
        const compile = (prefix: string, partial = false) => postgresIlikeGlob(
            (contains ? '%' : '') + escaped(prefix) + (contains || partial ? '%' : ''));
        const complete = compile(value);
        if (text.encode(complete).length <= 50)
            return `${column} GLOB ${bind(complete)}`;
        let prefix = '';
        for (const scalar of value) {
            if (text.encode(compile(prefix + scalar, true)).length > 50)
                break;
            prefix += scalar;
        }
        const prefilter = `${column} GLOB ${bind(compile(prefix, true))}`;
        const folded = postgresLowerSql(column), target = bind(postgresLower(value));
        const exact = contains ? `instr(${folded},${target})>0` : `${folded}=${target}`;
        return `(CASE WHEN ${prefilter} THEN ${exact} ELSE 0 END)`;
    };
    const equal = (v: string) => literal('trim(k.game_canonical)', v);
    const arms = [`k.resolved_topic_slug=${bind(value)}`, equal(value), `(s.topic_slug=${bind(value)}${value === 'freechat' ? '' : ' AND k.classified_at IS NULL'})`];
    const label = getGameFilterLabel(value);
    if (label)
        arms.push(equal(label));
    const types = resolveCategoryStreamTypes(value);
    if (types.length) {
        p.push(JSON.stringify(types));
        arms.push("(k.stream_type IN(SELECT value FROM json_each(?)) AND s.topic_slug IS NOT 'freechat')");
    }
    if (!isTypeCategory(value)) {
        arms.push(literal('s.title', '#' + value, true), literal('s.title', '＃' + value, true));
    }
    return '(' + arms.join(' OR ') + ')';
}
function shared(o: NonNullable<Parameters<StreamReadStore['listLiveStreams']>[0]>, p: Params): string[] {
    const out: string[] = [];
    if (o.channelIdsFilter) {
        p.push(JSON.stringify(o.channelIdsFilter.map(x => x.toLowerCase())));
        out.push('s.channel_id IN(SELECT value FROM json_each(?))');
    }
    if (o.branchFilter) {
        p.push(o.branchFilter);
        out.push('c.country=?');
    }
    if (o.gameFilter)
        out.push(category(o.gameFilter, p));
    if (o.platformFilter) {
        p.push(o.platformFilter);
        out.push('s.platform=?');
    }
    if (o.memberSlugsFilter?.length) {
        p.push(JSON.stringify(o.memberSlugsFilter));
        out.push('c.slug IN(SELECT value FROM json_each(?))');
    }
    return out;
}
function limit(n: number): number {
    if (!Number.isSafeInteger(n) || n < 0)
        throw Error('Invalid native stream limit');
    return n;
}
const cursorStamp = (raw: string) => { const d = new Date(raw), fraction = raw.match(/\.(\d{1,6})/)?.[1] ?? ''; return d.toISOString().slice(0, 19) + '.' + fraction.padEnd(6, '0') + 'Z'; };
const pgStamp = (raw: string | null) => raw == null ? null : raw.slice(0, 10) + ' ' + raw.slice(11, 19) + (raw.slice(20, 26).replace(/0+$/, '') ? '.' + raw.slice(20, 26).replace(/0+$/, '') : '') + '+00';
const micros = (v: string) => `(CAST(strftime('%s',substr(${v},1,19)||'Z') AS INTEGER)*1000000+CAST(substr(${v},21,6)AS INTEGER))`;
const duration = `(${micros('s.actual_end_at')}-${micros('s.actual_start_at')})`;
function durationArm(key: ArchiveDuration): string { const v = ARCHIVE_DURATION_BOUNDS[key]; return `(${duration}>=${v.minMinutes * 60000000}${v.maxMinutes == null ? '' : ` AND ${duration}<${v.maxMinutes * 60000000}`})`; }
const flag = (value: ArchiveFlag) => value === 'sub' ? "EXISTS(SELECT 1 FROM public__subtitle_track st WHERE st.platform=s.platform AND st.platform_video_id=s.platform_video_id)" : value === 'collab' ? "EXISTS(SELECT 1 FROM public__stream_collaborator sc WHERE sc.stream_id=s.id AND sc.review_status='approved')" : "EXISTS(SELECT 1 FROM public__clip_video cv WHERE cv.source_stream_id=s.id AND cv.status='visible')";
function archiveFilters(f: ArchiveFilterState, p: Params): string[] {
    const out: string[] = [], bound = (at: Date) => { p.push(stamp(at)); return '?'; };
    if (f.from && f.to) {
        const start = new Date(f.from + 'T00:00:00.000Z'), end = new Date(f.to + 'T00:00:00.000Z');
        end.setUTCDate(end.getUTCDate() + 1);
        out.push(`s.actual_end_at>=${bound(start)} AND s.actual_end_at<${bound(end)}`);
    }
    else if (f.year !== null)
        out.push(`s.actual_end_at>=${bound(new Date(Date.UTC(f.year, 0, 1)))} AND s.actual_end_at<${bound(new Date(Date.UTC(f.year + 1, 0, 1)))}`);
    else if (f.range)
        out.push(`s.actual_end_at>=${bound(new Date(Date.now() - ARCHIVE_RANGE_DAYS[f.range] * 86400000))}`);
    if (f.game)
        out.push(category(f.game, p));
    if (f.platform) {
        out.push('s.platform=?');
        p.push(f.platform);
    }
    if (f.branch) {
        out.push('c.country=?');
        p.push(f.branch);
    }
    if (f.members.length) {
        out.push('c.slug IN(SELECT value FROM json_each(?))');
        p.push(JSON.stringify(f.members));
    }
    if (f.durations.length)
        out.push(`(s.actual_start_at IS NOT NULL AND(${f.durations.map(durationArm).join(' OR ')}))`);
    for (const value of f.flags)
        out.push(flag(value));
    return out;
}
function summarizeFacets(rows: FacetRow[]): CategoryFacetCounts {
    const out: CategoryFacetCounts = { ...EMPTY_FACET_COUNTS, ranges: { ...EMPTY_FACET_COUNTS.ranges }, platforms: { ...EMPTY_FACET_COUNTS.platforms }, branches: { ...EMPTY_FACET_COUNTS.branches }, durations: { ...EMPTY_FACET_COUNTS.durations }, flags: { ...EMPTY_FACET_COUNTS.flags }, years: [], members: [] };
    const years = new Map<number, number>(), members = new Map<string, CategoryFacetMember>();
    for (const r of rows) {
        const n = Number(r.n);
        out.total += n;
        for (const k of ['3d', '7d', '1m', '3m', '6m', '1y'] as const)
            out.ranges[k] += Number(r['r' + k]);
        for (const k of ['short', 'mid', 'long'] as const)
            out.durations[k] += Number(r['d' + k]);
        out.flags.sub = (out.flags.sub ?? 0) + Number(r.fsub);
        out.flags.collab = (out.flags.collab ?? 0) + Number(r.fcollab);
        if (r.platform === 'youtube' || r.platform === 'twitch')
            out.platforms[r.platform as 'youtube' | 'twitch'] += n;
        if (r.country === 'JP' || r.country === 'EN')
            out.branches[r.country as 'JP' | 'EN'] += n;
        const year = Number(r.year);
        years.set(year, (years.get(year) ?? 0) + n);
        const member = members.get(r.slug);
        if (member)
            member.count += n;
        else
            members.set(r.slug, { slug: r.slug, displayName: r.displayName, avatarUrl: r.avatarUrl, country: r.country, count: n });
    }
    out.years = [...years].map(([year, count]) => ({ year, count })).sort((a, b) => b.year - a.year);
    out.members = [...members.values()].sort((a, b) => b.count - a.count || a.slug.localeCompare(b.slug));
    return out;
}

/** Shared, fixed archive policy used by the subtitle metadata catalog. */
export { visibleArchive as nativeVisibleArchiveWhere, archive as nativeArchiveWhere, joins as nativeStreamJoins, projection as nativeStreamCardProjection,
    duration as nativeStreamDurationMicros, archiveFilters as nativeArchiveFilterConditions,
    card as nativeStreamCard, summarizeFacets as summarizeNativeArchiveFacets };
/** `subtitlesOnly` serves the subtitle catalog, which lists no members-only archive: its facet counts leave them out too. */
export function nativeArchiveFacetStatement(subtitlesOnly = false): string {
    const counters = [...Object.entries(ARCHIVE_RANGE_DAYS).map(([key, days]) => `count(*)FILTER(WHERE s.actual_end_at>=(strftime('%Y-%m-%dT%H:%M:%f','now','-${days} days')||'000Z'))AS r${key}`), ...(['short', 'mid', 'long'] as const).map(k => `count(*)FILTER(WHERE s.actual_start_at IS NOT NULL AND ${durationArm(k)})AS d${k}`), ...(['sub', 'collab'] as const).map(k => `count(*)FILTER(WHERE ${flag(k)})AS f${k}`)];
    return `SELECT c.slug,c.display_name AS displayName,c.avatar_url AS avatarUrl,c.country,s.platform,CAST(substr(s.actual_end_at,1,4)AS INTEGER)AS year,count(*)AS n,${counters.join(',')} ${joins} WHERE ${archive}${subtitlesOnly ? ' AND s.is_members_only=0 AND ' + flag('sub') : ''} GROUP BY c.id,s.platform,substr(s.actual_end_at,1,4)`;
}
export function createD1StreamReadStore(binding: NativeWebBinding): StreamReadStore {
    async function read<T = Row>(sql: string, p: Params = [], maxRows = 100000): Promise<T[]> {
        if (text.encode(JSON.stringify(p)).length > 65536)
            throw Error('Native stream input exceeds64KiB');
        const rs = await withD1YouTubeCommit(5000, () => binding.batch([binding.prepare(sql).bind(...p)]), currentQueryAbortSignal());
        if (!Array.isArray(rs) || rs.length !== 1 || rs[0]?.success !== true || !Array.isArray(rs[0].results) || rs[0].results.length > maxRows || text.encode(JSON.stringify(rs)).length > 2 * 1024 * 1024 || !Number.isSafeInteger(rs[0].meta?.rows_read) || rs[0].meta.rows_read < 0 || rs[0].meta.rows_written !== 0 || !Number.isSafeInteger(rs[0].meta?.size_after) || rs[0].meta.size_after < 0)
            throw Error('Invalid native stream read receipt');
        return rs[0].results as T[];
    }
    function window(kind: 'live' | 'upcoming' | 'recent', now: number, hours: number, p: Params) {
        const at = (n: number) => { p.push(stamp(new Date(n))); return '?'; };
        if (kind === 'live')
            return `${visible} AND(s.status='live' OR(s.status='scheduled' AND s.scheduled_start_at>=${at(now - 5400000)} AND s.scheduled_start_at<=${at(now + 300000)}))`;
        if (kind === 'upcoming')
            return `${visible} AND s.status='scheduled' AND s.scheduled_start_at>${at(now + 300000)} AND s.scheduled_start_at<=${at(now + hours * 3600000)}`;
        // An archive made private or removed on YouTube leaves the recent feeds (it keeps its tag on channel and search pages).
        return `${visible} AND s.has_archive=true AND s.status='ended' AND s.archive_unavailable_at IS NULL AND s.actual_end_at>${at(now - hours * 3600000)}`;
    }
    const store = {
        async listHomeFeedSnapshot(o = {}) {
            const snapshotAtMs = Date.now(), out = { snapshotAtMs, live: [] as StreamCardRow[], upcoming: [] as StreamCardRow[], recent: [] as StreamCardRow[] };
            if (skipBuildTimeQuery())
                return out;
            const p: Params = [], arms = (['live', 'upcoming', 'recent'] as const).map(kind => { const where = [window(kind, snapshotAtMs, kind === 'upcoming' ? 168 : 48, p), ...shared(o, p)], order = kind === 'live' ? liveOrder + ',s.id ASC' : kind === 'upcoming' ? 's.scheduled_start_at ASC,s.id ASC' : 's.actual_end_at DESC,s.id DESC'; return `SELECT * FROM(SELECT ${projection},'${kind}' AS bucket,row_number()OVER(ORDER BY ${order})AS position ${kind === 'recent' ? archiveJoins : joins} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT 30)`; });
            const rows = await read(arms.join(' UNION ALL ') + ' ORDER BY bucket,position', p, 90), cards = await flags(rows.map(card));
            rows.forEach((r, i) => out[r.bucket as 'live'].push(cards[i]!));
            return out;
        },
        async listLiveStreams(o = {}) {
            if (skipBuildTimeQuery())
                return [];
            const p: Params = [], where = [window('live', Date.now(), 24, p), ...shared(o, p)];
            p.push(limit(o.limit ?? 24));
            return flags((await read(`SELECT ${projection} ${joins} WHERE ${where.join(' AND ')} ORDER BY ${liveOrder} LIMIT ?`, p)).map(card));
        },
        async listUpcomingStreams(o = {}) {
            if (skipBuildTimeQuery())
                return [];
            const p: Params = [], now = Date.now(), where = [window('upcoming', now, o.withinHours ?? 24, p), ...shared(o, p)];
            if (o.cursor) {
                p.push(cursorStamp(o.cursor.at));
                if (o.cursor.id) {
                    p.push(o.cursor.id.toLowerCase());
                    where.push('(s.scheduled_start_at,s.id)>(?,?)');
                }
                else
                    where.push('s.scheduled_start_at>?');
            }
            else if (o.after && o.after.getTime() > now + 300000) {
                p.push(stamp(o.after));
                where.push('s.scheduled_start_at>?');
            }
            p.push(limit(o.limit ?? 24), Math.min(600000, Math.max(0, Math.floor(o.offset ?? 0))));
            const rows = await read(`SELECT ${projection} ${joins} WHERE ${where.join(' AND ')} ORDER BY s.scheduled_start_at ASC,s.id ASC LIMIT ? OFFSET ?`, p);
            return flags(rows.map(r => ({ ...card(r), ...(o.withCursor ? { cursorAt: pgStamp(r.scheduledStartAt == null ? null : String(r.scheduledStartAt)) } : {}) })));
        },
        async listRecentStreams(o = {}) {
            if (skipBuildTimeQuery())
                return [];
            const p: Params = [], where = [window('recent', Date.now(), o.withinHours ?? 24, p), ...shared(o, p)];
            if (o.cursor) {
                p.push(cursorStamp(o.cursor.at));
                if (o.cursor.id) {
                    p.push(o.cursor.id.toLowerCase());
                    where.push('(s.actual_end_at,s.id)<(?,?)');
                }
                else
                    where.push('s.actual_end_at<?');
            }
            else if (o.before) {
                p.push(stamp(o.before));
                where.push('s.actual_end_at<?');
            }
            p.push(limit(o.limit ?? 24));
            const rows = await read(`SELECT ${projection} ${archiveJoins} WHERE ${where.join(' AND ')} ORDER BY s.actual_end_at DESC,s.id DESC LIMIT ?`, p);
            return flags(rows.map(r => ({ ...card(r), ...(o.withCursor ? { cursorAt: pgStamp(r.actualEndAt == null ? null : String(r.actualEndAt)) } : {}) })));
        },
        async countFeedStreams(kind, o = {}) {
            if (skipBuildTimeQuery())
                return 0;
            const p: Params = [], where = [window(kind, Date.now(), o.withinHours ?? 24, p), ...shared(o, p)];
            return Number((await read(`SELECT count(*)AS total ${joins} WHERE ${where.join(' AND ')}`, p, 1))[0]?.total ?? 0);
        },
        async getPollFreshness() {
            if (skipBuildTimeQuery())
                return summarizePollFreshness([]);
            const rows = await read("SELECT l.last_successful_poll_at AS lastSuccessfulPollAt,l.poll_interval_seconds AS pollIntervalSeconds FROM public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id WHERE c.is_active=1 AND c.review_status='approved'");
            return summarizePollFreshness(rows as {
                lastSuccessfulPollAt: string | null;
                pollIntervalSeconds: number;
            }[]);
        },
        async getStreamByPlatformId(platform, videoId) {
            const rows = await read<Row & {
                channelPlatformHandle: string | null;
                description: string | null;
            }>(`SELECT ${projection},l.platform_handle AS channelPlatformHandle,s.description ${joins} LEFT JOIN public__channel_platform_link l ON l.channel_id=c.id AND l.platform=s.platform WHERE s.platform=? AND s.platform_video_id=? AND ${visible} LIMIT 1`, [platform, videoId], 1), r = rows[0];
            return r ? { ...card(r), channelPlatformHandle: r.channelPlatformHandle ?? null, description: r.description ?? null } : null;
        },
        async listAllChannelsCached(_bucket) {
            if (skipBuildTimeQuery())
                return [];
            void _bucket;
            const rows = await read(`WITH rollup AS(SELECT s.channel_id,max(s.status='live')AS isLive,count(*)FILTER(WHERE s.status='scheduled')AS upcomingCount,max(coalesce(s.actual_end_at,s.actual_start_at))AS lastStreamAt FROM public__stream s WHERE s.is_hidden=false AND ${placeholder} GROUP BY s.channel_id)
    SELECT c.id,c.slug,c.display_name AS displayName,c.avatar_url AS avatarUrl,c.accent_color AS accentColor,c.debut_date AS debutDate,c.country,c.primary_platform AS primaryPlatform,coalesce(r.isLive,0)AS isLive,coalesce(r.upcomingCount,0)AS upcomingCount,r.lastStreamAt FROM public__channel c LEFT JOIN rollup r ON r.channel_id=c.id WHERE c.is_active=1 AND c.review_status='approved' ORDER BY c.debut_date ASC NULLS LAST,c.display_name ASC`);
            return rows.map(r => ({ ...r, isLive: Boolean(r.isLive), upcomingCount: Number(r.upcomingCount), lastStreamAt: date(r.lastStreamAt) })) as Awaited<ReturnType<StreamReadStore['listAllChannelsCached']>>;
        },
        async getChannelBySlug(slug) {
            const rows = await read("SELECT * FROM public__channel WHERE slug=? AND is_active=1 AND review_status='approved' LIMIT 1", [slug], 1);
            if (!rows[0])
                return null;
            const r = rows[0];
            return Object.fromEntries(Object.entries(getTableColumns(nativeChannel)).map(([key, col]) => [key, r[col.name] == null ? null : col.mapFromDriverValue(r[col.name])])) as Awaited<ReturnType<StreamReadStore['getChannelBySlug']>>;
        },
        async listChannelPlatformLinks(channelId) { return await read<Awaited<ReturnType<StreamReadStore['listChannelPlatformLinks']>>[number]>('SELECT platform,platform_channel_id AS platformChannelId,platform_handle AS platformHandle FROM public__channel_platform_link WHERE channel_id=?', [channelId.toLowerCase()]); },
        async listChannelStreams(channelId, status, n = 50, offset = 0) {
            const order = status === 'ended' ? 's.actual_end_at DESC NULLS FIRST' : status === 'live' ? 's.actual_start_at ASC NULLS LAST' : 's.scheduled_start_at ASC NULLS LAST';
            const rows = await read(`SELECT ${projection} ${joins} WHERE s.channel_id=? AND s.status=? AND ${visible}${status === 'ended' ? ' AND s.has_archive=true' : ''} ORDER BY ${order} LIMIT ? OFFSET ?`, [channelId.toLowerCase(), status, limit(n), limit(offset)]);
            return flags(rows.map(card));
        },
        async listSyndicationStreams(n) {
            if (skipBuildTimeQuery())
                return [];
            return flags((await read(`SELECT ${projection} ${joins} WHERE ${visible} AND s.status IN('live','scheduled') ORDER BY s.actual_start_at DESC NULLS LAST,s.scheduled_start_at DESC NULLS FIRST LIMIT ?`, [limit(n)])).map(card));
        },
        async listChannelUpcomingStreamsForCalendar(channelId, n) {
            if (skipBuildTimeQuery())
                return [];
            return (await read(`SELECT s.platform,s.platform_video_id AS platformVideoId,s.title,s.scheduled_start_at AS scheduledStartAt FROM public__stream s WHERE s.channel_id=? AND s.status='scheduled' AND s.is_hidden=false AND ${placeholder} AND s.scheduled_start_at IS NOT NULL ORDER BY s.scheduled_start_at ASC LIMIT ?`, [channelId.toLowerCase(), limit(n)])).map(r => ({ ...r, scheduledStartAt: new Date(String(r.scheduledStartAt)) })) as Awaited<ReturnType<StreamReadStore['listChannelUpcomingStreamsForCalendar']>>;
        },
        async listRecentlyUpdatedStreams(n) {
            if (skipBuildTimeQuery())
                return [];
            return (await read(`SELECT s.platform,s.platform_video_id AS platformVideoId,s.status,s.scheduled_start_at AS scheduledStartAt,s.actual_start_at AS actualStartAt,s.actual_end_at AS actualEndAt FROM public__stream s JOIN public__channel c ON c.id=s.channel_id WHERE ${visible} AND(s.status='live' OR(s.status='ended' AND s.has_archive=true)) ORDER BY coalesce(s.actual_end_at,s.actual_start_at,s.scheduled_start_at)DESC NULLS FIRST LIMIT ?`, [limit(n)])).map(r => ({ ...r, scheduledStartAt: date(r.scheduledStartAt), actualStartAt: date(r.actualStartAt), actualEndAt: date(r.actualEndAt) })) as Awaited<ReturnType<StreamReadStore['listRecentlyUpdatedStreams']>>;
        },
        async getExternalStreamByPlatformId(platform, videoId) {
            const rows = await read<ExternalRow>(`SELECT es.id,es.platform,es.platform_video_id AS platformVideoId,es.title,es.description,es.thumbnail_url AS thumbnailUrl,es.status,es.scheduled_start_at AS scheduledStartAt,es.actual_start_at AS actualStartAt,es.actual_end_at AS actualEndAt,es.expires_at AS expiresAt,es.detected_via_stream_id AS detectedViaStreamId,x.id AS externalId,x.display_name AS displayName,x.raw_name AS rawName,x.avatar_url AS avatarUrl,CASE WHEN es.platform=x.secondary_platform THEN x.secondary_channel_url ELSE x.channel_url END AS channelUrl,CASE WHEN es.platform=x.secondary_platform THEN x.secondary_handle ELSE x.platform_handle END AS platformHandle,CASE WHEN es.platform=x.secondary_platform THEN x.secondary_channel_id ELSE x.platform_channel_id END AS platformChannelId FROM public__external_stream es JOIN public__external_streamer x ON x.id=es.external_streamer_id WHERE es.platform=? AND es.platform_video_id=? AND es.expires_at>(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z') AND x.review_status='approved' LIMIT 1`, [platform, videoId], 1), r = rows[0];
            return r ? { kind: 'external', id: r.id, platform: r.platform, platformVideoId: r.platformVideoId, title: r.title ?? '', description: r.description, status: r.status, scheduledStartAt: date(r.scheduledStartAt), actualStartAt: date(r.actualStartAt), actualEndAt: date(r.actualEndAt), thumbnailUrl: r.thumbnailUrl, expiresAt: new Date(String(r.expiresAt)), detectedViaStreamId: r.detectedViaStreamId, external: { id: r.externalId, displayName: r.displayName || r.rawName, avatarUrl: r.avatarUrl, channelUrl: r.channelUrl, platformHandle: r.platformHandle, platformChannelId: r.platformChannelId } } : null;
        },
        async listArchiveStreams(o) {
            if (skipBuildTimeQuery())
                return [];
            const p: Params = [], where = [archive, ...archiveFilters(o.filters, p)], order = o.filters.sort === 'old' ? 's.actual_end_at ASC,s.id ASC' : o.filters.sort === 'long' ? `${duration} DESC NULLS LAST,s.actual_end_at DESC,s.id DESC` : 's.actual_end_at DESC,s.id DESC';
            p.push(limit(o.limit), limit(o.offset));
            return flags((await read(`SELECT ${projection} ${archiveJoins} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`, p)).map(card));
        },
        async getArchiveTotal(f) {
            if (skipBuildTimeQuery())
                return 0;
            const p: Params = [], where = [archive, ...archiveFilters(f, p)];
            return Number((await read(`SELECT count(*)AS total ${joins} WHERE ${where.join(' AND ')}`, p, 1))[0]?.total ?? 0);
        },
        async getArchiveDropCounts(states) {
            if (skipBuildTimeQuery())
                return states.map(() => 0);
            if (!states.length)
                return [];
            const p: Params = [], cols = states.map((f, i) => `count(*)FILTER(WHERE ${archiveFilters(f, p).join(' AND ') || '1'})AS c${i}`);
            const r = (await read(`SELECT ${cols.join(',')} ${joins} WHERE ${archive}`, p, 1))[0];
            return states.map((_, i) => Number(r?.['c' + i] ?? 0));
        },
        async getArchiveFacetCounts() {
            if (skipBuildTimeQuery())
                return EMPTY_FACET_COUNTS;
            return summarizeFacets(await read<FacetRow>(nativeArchiveFacetStatement()));
        },
        async listArchiveGameOptions(n = 60) {
            if (skipBuildTimeQuery())
                return [];
            const rows = await read<{
                label: string;
                count: number;
            }>(`WITH labels AS MATERIALIZED(SELECT trim(k.game_canonical)AS label,count(*)AS n ${joins} WHERE ${archive} AND k.game_canonical IS NOT NULL AND trim(k.game_canonical)<>'' GROUP BY trim(k.game_canonical)),spellings AS MATERIALIZED(SELECT ${postgresLowerSql('label')} AS key,label,n FROM labels),ranked AS(SELECT key,label,sum(n)OVER(PARTITION BY key)AS count,row_number()OVER(PARTITION BY key ORDER BY n DESC,label ASC)AS position FROM spellings) SELECT key,label,count FROM ranked WHERE position=1 ORDER BY count DESC,key ASC LIMIT ?`, [limit(n)]);
            return rows.map(r => ({ value: r.label, label: r.label, count: Number(r.count) }));
        },
    } satisfies StreamReadStore;
    return store;
}
