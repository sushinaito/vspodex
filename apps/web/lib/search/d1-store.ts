import { currentQueryAbortSignal, visibleChannelWhere } from '@tsukimi/db';
import { withD1YouTubeCommit } from '@tsukimi/db/d1';
import { nativeVisibleStreamWhere } from '@/lib/db/d1-public-read';
import { assertNativeSearchAdmitted, type NativeWebBinding } from '@/lib/db/native-web-context';
import { expandAliasesToTeams } from '@/lib/groups';
import { suggestCategories, mergeCategoryHits } from '@/lib/streams/categories';
import { expandGameQuery } from '@/lib/streams/game-aliases';
import { searchIndexCtes, rankingSql, type SearchMatch } from './native-index';
import type { SearchChannelHit, SearchStreamHit, SearchClipHit, SearchClipChannelHit } from './queries';
const encoder = new TextEncoder(), channelVisible = visibleChannelWhere('c'), streamVisible = nativeVisibleStreamWhere('s', 'c');
type Params = (string | number | null)[];
type Row = Record<string, unknown>;
const bind = (p: Params, v: string | number | null) => { p.push(v); return '?' + p.length; };
const jsonRows = (columns: string[], query: string) => `(SELECT json_group_array(json_object(${columns.map(c => "'" + c + "'," + c).join(',')}))FROM(${query}))`;
const sourceMatch = (kind: number, source: string) => `${source} IN(SELECT source_id FROM search_matched WHERE kind=${kind})`;
const streamColumns = ['id', 'platform', 'platformVideoId', 'title', 'status', 'scheduledStartAt', 'actualStartAt', 'actualEndAt', 'thumbnailUrl', 'concurrentViewers', 'channelSlug', 'channelDisplayName', 'channelAvatarUrl', 'av'];
const streamProjection = 's.id,s.platform,s.platform_video_id platformVideoId,s.title,s.status,s.scheduled_start_at scheduledStartAt,s.actual_start_at actualStartAt,s.actual_end_at actualEndAt,s.thumbnail_url thumbnailUrl,s.concurrent_viewers concurrentViewers,c.slug channelSlug,c.display_name channelDisplayName,c.avatar_url channelAvatarUrl,(s.is_members_only+2*(s.archive_unavailable_at IS NOT NULL)) av';
const streamFrom = 'public__stream s JOIN public__channel c ON c.id=s.channel_id LEFT JOIN public__stream_classification sc ON sc.stream_id=s.id';
const dates = (rows: Row[]) => rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, ['scheduledStartAt', 'actualStartAt', 'actualEndAt', 'publishedAt'].includes(key) && value !== null ? new Date(value as string) : value])));
// `av` is the same availability bit set as the card projection's: bit 0 (1) is members-only, bit 1 (2) is an archive
// made private or removed, other bits are ignored. It never reaches a hit; each flag is added only when true, so
// unflagged hits keep the frozen PostgreSQL shape.
const hits = (rows: Row[]) => dates(rows).map(({ av, ...hit }) => {
    const bits = Number(av ?? 0);
    return { ...hit, ...((bits & 1) === 1 ? { isMembersOnly: true } : {}), ...((bits & 2) === 2 ? { archiveUnavailable: true } : {}) };
}) as unknown as SearchStreamHit[];
const limit = (n: number, max: number) => { if (!Number.isSafeInteger(n) || n < 0 || n > max)
    throw Error('Native search limit outside source fit'); return n; };
export function createD1SearchStore(binding: NativeWebBinding) {
    async function read(matches: SearchMatch[], prepare: (p: Params) => {
        ctes?: string;
        payload: string;
        sourceCount?: string;
    }) {
        assertNativeSearchAdmitted(matches.length > 0);
        const p: Params = [], index = searchIndexCtes(matches, p), query = prepare(p), sql = `WITH ${index.ctes}${query.ctes ? ',' + query.ctes : ''} SELECT profile,clean,literal_visited,trigram_visited,${query.sourceCount ?? '0'} source_visited,${query.payload}payload FROM search_gate CROSS JOIN search_usage`;
        if (encoder.encode(JSON.stringify(p)).length > 1048576 || encoder.encode(sql).length > 100000)
            throw Error('Native search statement bound');
        return withD1YouTubeCommit(5000, async () => { const rs = await binding.batch([binding.prepare(sql).bind(...p)]), r = rs?.[0]; if (!Array.isArray(rs) || rs.length !== 1 || r?.success !== true || !Array.isArray(r.results) || r.results.length !== 1 || !Number.isSafeInteger(r.meta?.rows_read) || r.meta.rows_read < 0 || r.meta?.rows_written !== 0 || !Number.isSafeInteger(r.meta?.size_after) || r.meta.size_after < 0 || encoder.encode(JSON.stringify(rs)).length > 2097152)
            throw Error('Invalid native search receipt'); const v = r.results[0] as Row; if (v.profile !== 1 || v.clean !== 1)
            throw Error('Native search profile or freshness guard'); if (!['literal_visited', 'trigram_visited', 'source_visited'].every(k => Number.isSafeInteger(v[k]) && Number(v[k]) >= 0))
            throw Error('Invalid native search usage'); if (Number(v.literal_visited) > 100000 || Number(v.trigram_visited) > 20000 || Number(v.source_visited) > 100000)
            throw Error('Native search source exceeds admitted candidate budget'); if (typeof v.payload !== 'string')
            throw Error('Invalid native search payload'); return JSON.parse(v.payload); }, currentQueryAbortSignal());
    }
    const channelWhere = (q: string, p: Params) => `(${sourceMatch(1, 'c.id')} OR ${sourceMatch(2, 'c.id')} OR ${sourceMatch(3, 'c.id')} OR c.legacy_team IN(SELECT value FROM json_each(${bind(p, JSON.stringify(expandAliasesToTeams(q).teamKeys))})))`;
    const channelMatches = (q: string): SearchMatch[] => [{ q, kinds: [1, 2, 3], similarity: [1] }];
    const matches = (q: string): SearchMatch[] => [{ q, kinds: [4], similarity: [4] }, ...[q, ...expandGameQuery(q)].map(q => ({ q, kinds: [8] }))];
    const streamCandidates = (q: string, ids: string[], p: Params) => { const types = suggestCategories(q).filter(c => c.kind === 'type').flatMap(c => c.value === 'freechat' ? [] : [c.value]); return `stream_candidates AS MATERIALIZED(SELECT source_id id FROM search_matched WHERE kind IN(4,8) UNION SELECT s.id FROM json_each(${bind(p, JSON.stringify(ids))})i CROSS JOIN public__stream s ON s.channel_id=i.value UNION SELECT id FROM public__stream WHERE is_hidden=false AND topic_slug IS NOT NULL AND topic_slug=${bind(p, q.trim().toLowerCase())} UNION SELECT s.id FROM json_each(${bind(p, JSON.stringify(types))})t CROSS JOIN public__stream_classification sc ON sc.stream_type=t.value CROSS JOIN public__stream s ON s.id=sc.stream_id WHERE s.topic_slug IS NOT 'freechat' LIMIT 100001)`; };
    const rows = async (q: string, ids: string[], mode: 'current' | 'archive' | 'suggestion', n: number, offset = 0, statuses?: readonly string[]) => read(matches(q), p => {
        const candidates = streamCandidates(q, ids, p), from = 'stream_candidates matched CROSS JOIN ' + streamFrom, where = [streamVisible, 's.id=matched.id', '(SELECT count(*) FROM stream_candidates)<=100000'];
        if (mode === 'current')
            where.push("s.status IN('live','scheduled')");
        if (mode === 'archive')
            where.push("s.status='ended' AND s.has_archive=1 AND s.actual_end_at IS NOT NULL");
        if (statuses?.length)
            where.push(`s.status IN(SELECT value FROM json_each(${bind(p, JSON.stringify(statuses))}))`);
        let order = "(s.status='live')DESC,s.concurrent_viewers DESC NULLS LAST,s.scheduled_start_at ASC NULLS LAST";
        if (mode === 'archive')
            order = 's.actual_end_at DESC NULLS FIRST';
        if (mode === 'suggestion') {
            const score = rankingSql(4, 's.id', q, p);
            order = `(s.status='live')DESC,${score} DESC,coalesce(s.actual_start_at,s.scheduled_start_at,s.actual_end_at)DESC NULLS FIRST`;
        }
        const query = `SELECT ${streamProjection} FROM ${from} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${bind(p, limit(n, 1000))} OFFSET ${bind(p, limit(offset, 10000000))}`;
        return { ctes: candidates, sourceCount: '(SELECT count(*) FROM stream_candidates)', payload: mode === 'archive' ? `json_object('rows',json(${jsonRows(streamColumns, query)}),'total',(SELECT count(*)FROM ${from} WHERE ${where.join(' AND ')}))` : jsonRows(streamColumns, query) };
    });
    return {
        async matchingChannelIds(q: string): Promise<string[]> { return read(channelMatches(q), p => ({ payload: `(SELECT json_group_array(id)FROM(SELECT c.id FROM public__channel c WHERE ${channelVisible} AND ${channelWhere(q, p)}))` })); },
        async searchChannels(q: string, n = 24): Promise<SearchChannelHit[]> { return read(channelMatches(q), p => { const where = channelWhere(q, p), score = rankingSql(1, 'c.id', q, p); return { payload: jsonRows(['id', 'slug', 'displayName', 'avatarUrl'], `SELECT c.id,c.slug,c.display_name displayName,c.avatar_url avatarUrl FROM public__channel c WHERE ${channelVisible} AND ${where} ORDER BY ${score} DESC LIMIT ${bind(p, limit(n, 1000))}`) }; }); },
        async searchCategories(q: string, n = 10) { const result = await read([q, ...expandGameQuery(q)].map(q => ({ q, kinds: [8] })), p => ({ ctes: `spellings AS MATERIALIZED(SELECT d.folded,sc.game_canonical label,count(*)n FROM app_search_document d JOIN public__stream_classification sc ON sc.stream_id=d.source_id JOIN public__stream s ON s.id=sc.stream_id JOIN public__channel c ON c.id=s.channel_id WHERE d.kind=8 AND ${streamVisible} AND ${sourceMatch(8, 's.id')} GROUP BY d.folded,sc.game_canonical), categories AS(SELECT *,sum(n)OVER(PARTITION BY folded)count,row_number()OVER(PARTITION BY folded ORDER BY n DESC,label)position FROM spellings)`, payload: jsonRows(['label', 'count'], `SELECT label,count FROM categories WHERE position=1 ORDER BY count DESC LIMIT ${bind(p, limit(n, 1000))}`) })); return mergeCategoryHits(q, result, n); },
        async searchCurrentStreams(q: string, ids: string[], n = 60): Promise<SearchStreamHit[]> { return hits(await rows(q, ids, 'current', n)); },
        async searchArchiveStreams(q: string, ids: string[], o: {
            limit: number;
            offset: number;
        }) { const result = await rows(q, ids, 'archive', o.limit, o.offset); return { rows: hits(result.rows), total: result.total as number }; },
        async searchStreamSuggestions(q: string, n = 8, statuses?: readonly string[]): Promise<SearchStreamHit[]> { const ids = await this.matchingChannelIds(q); return hits(await rows(q, ids, 'suggestion', n, 0, statuses)); },
        async searchClips(q: string, ids: string[], o: {
            limit: number;
            offset: number;
        }) {
            return read([{ q, kinds: [5, 6], similarity: [5] }], p => {
                const ctes = `clip_candidates AS MATERIALIZED(SELECT source_id id FROM search_matched WHERE kind=5 UNION SELECT v.id FROM search_matched m CROSS JOIN public__clip_video v ON v.clip_channel_id=m.source_id WHERE m.kind=6 UNION SELECT t.clip_video_id FROM json_each(${bind(p, JSON.stringify(ids))})i CROSS JOIN public__clip_video_talent t ON t.channel_id=i.value LIMIT 100001)`, where = "v.id=matched.id AND v.status='visible' AND c.review_status='approved' AND(SELECT count(*) FROM clip_candidates)<=100000", from = 'clip_candidates matched CROSS JOIN public__clip_video v JOIN public__clip_channel c ON c.id=v.clip_channel_id', columns = ['total', 'id', 'platformVideoId', 'title', 'thumbnailUrl', 'durationSeconds', 'isShort', 'publishedAt', 'clipChannelId', 'clipChannelName', 'clipChannelAvatarUrl'], query = `SELECT count(*) OVER()total,v.id,v.platform_video_id platformVideoId,v.title,v.thumbnail_url thumbnailUrl,v.duration_seconds durationSeconds,v.is_short isShort,v.published_at publishedAt,c.id clipChannelId,c.display_name clipChannelName,c.avatar_url clipChannelAvatarUrl FROM ${from} WHERE ${where} ORDER BY v.published_at DESC NULLS FIRST,v.id DESC LIMIT ${bind(p, limit(o.limit, 1000))} OFFSET ${bind(p, limit(o.offset, 10000000))}`;
                return { ctes, sourceCount: '(SELECT count(*) FROM clip_candidates)', payload: `json_object('rows',json(${jsonRows(columns, query)}),'total',(SELECT count(*) FROM ${from} WHERE ${where}))` };
            }).then(result => ({ rows: dates(result.rows).map(v => ({ ...v, isShort: !!v.isShort })) as unknown as SearchClipHit[], total: result.total as number, hasNext: o.offset + o.limit < result.total }));
        },
        async searchClipChannels(q: string, n = 12): Promise<SearchClipChannelHit[]> { return read([{ q, kinds: [6, 7], similarity: [6] }], p => ({ payload: jsonRows(['id', 'platformChannelId', 'displayName', 'avatarUrl', 'platformHandle', 'clipCount'], `SELECT c.id,c.platform_channel_id platformChannelId,c.display_name displayName,c.avatar_url avatarUrl,c.platform_handle platformHandle,count(v.id)clipCount FROM public__clip_channel c LEFT JOIN public__clip_video v ON v.clip_channel_id=c.id AND v.status='visible' WHERE c.review_status='approved' AND(${sourceMatch(6, 'c.id')}OR ${sourceMatch(7, 'c.id')})GROUP BY c.id ORDER BY clipCount DESC LIMIT ${bind(p, limit(n, 1000))}`) })); },
        async paletteRecent(n = 5): Promise<Pick<SearchStreamHit, 'id' | 'platform' | 'platformVideoId' | 'title' | 'channelDisplayName'>[]> { return read([], p => ({ payload: jsonRows(['id', 'platform', 'platformVideoId', 'title', 'channelDisplayName'], `SELECT s.id,s.platform,s.platform_video_id platformVideoId,s.title,c.display_name channelDisplayName FROM public__stream s JOIN public__channel c ON c.id=s.channel_id WHERE ${streamVisible} AND s.actual_start_at IS NOT NULL ORDER BY s.actual_start_at DESC LIMIT ${bind(p, limit(n, 1000))}`) })); },
    };
}
