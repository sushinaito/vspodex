import { currentQueryAbortSignal, type ClipLanguage } from '@tsukimi/db';
import { createD1Db, withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { AnyD1Database } from 'drizzle-orm/d1';
import { nativePublicIdentity } from '@/lib/db/d1-public-read';
import type { ClipReadStore } from './read-store';
import type { ClipCardRow, ClipFeedFilters, ClipChannelProfile, ClipTalentOption } from './postgres-read-store';
import { clipRangeDays } from './filters';
type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const utf8 = new TextEncoder(), MAX_BYTES = 2 * 1024 * 1024;
const visibility = "v.status='visible' AND c.review_status='approved'";
const order = 'v.published_at DESC NULLS FIRST,v.id DESC';
const card = `v.id,v.platform_video_id AS platformVideoId,v.title,v.thumbnail_url AS thumbnailUrl,v.duration_seconds AS durationSeconds,v.is_short AS isShort,v.published_at AS publishedAt,c.language,
 c.id AS clipChannelId,c.display_name AS clipChannelName,c.avatar_url AS clipChannelAvatar,c.platform_channel_id AS clipChannelPlatformId,
 s.id AS sourceStreamId,s.platform AS sourceStreamPlatform,s.platform_video_id AS sourceStreamVideoId,s.title AS sourceStreamTitle`;
const joins = 'JOIN public__clip_channel c ON c.id=v.clip_channel_id LEFT JOIN public__stream s ON s.id=v.source_stream_id AND s.is_hidden=0';
type Row = {
    id: string;
    platformVideoId: string;
    title: string;
    thumbnailUrl: string | null;
    durationSeconds: number | null;
    isShort: number;
    publishedAt: string | null;
    language: ClipLanguage | null;
    clipChannelId: string;
    clipChannelName: string | null;
    clipChannelAvatar: string | null;
    clipChannelPlatformId: string;
    sourceStreamId: string | null;
    sourceStreamPlatform: string | null;
    sourceStreamVideoId: string | null;
    sourceStreamTitle: string | null;
    total?: number;
};
// Reused by private favorite pages; their owner/block predicates and cache
// policy remain outside this public store.
export {card as nativeClipCardColumns,joins as nativeClipCardJoins,filterSQL as nativeClipFilters,toCard as nativeClipCard};
export type {Row as NativeClipCardRow};
function page(options: {
    limit?: number;
    offset?: number;
} = {}) { const limit = Math.min(Math.max(options.limit ?? 24, 1), 60), offset = Math.max(options.offset ?? 0, 0); if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset))
    throw Error('Invalid clip page'); return { limit, offset }; }
function filterSQL(filters: ClipFeedFilters, params: (string | number | null)[]) {
    const p = (v: string | number) => { params.push(v); return '?' + params.length; }, conditions = [visibility];
    if (filters.from && filters.to)
        conditions.push(`v.published_at>=${p(filters.from + 'T00:00:00.000000Z')} AND v.published_at<(strftime('%Y-%m-%dT%H:%M:%S',${p(filters.to)},'+1 day')||'.000000Z')`);
    else if (filters.year)
        conditions.push(`v.published_at>=${p(String(filters.year).padStart(4, '0') + '-01-01T00:00:00.000000Z')} AND v.published_at<${p(String(filters.year + 1).padStart(4, '0') + '-01-01T00:00:00.000000Z')}`);
    else {
        const days = clipRangeDays(filters.range ?? 'all');
        if (days !== undefined)
            conditions.push(`v.published_at>=(strftime('%Y-%m-%dT%H:%M:%f','now','-'||${p(days)}||' days')||'000Z')`);
    }
    if (filters.languages?.length)
        conditions.push(`c.language IN(SELECT value FROM json_each(${p(JSON.stringify(filters.languages))}))`);
    if (filters.shorts !== undefined)
        conditions.push(`v.is_short=${p(Number(filters.shorts))}`);
    const slugs = filters.talentSlugs ?? (filters.talentSlug ? [filters.talentSlug] : []);
    if (slugs.length)
        conditions.push(`EXISTS(SELECT 1 FROM public__clip_video_talent t JOIN public__channel ch ON ch.id=t.channel_id WHERE t.clip_video_id=v.id AND ch.slug IN(SELECT value FROM json_each(${p(JSON.stringify(slugs))})))`);
    return conditions.join(' AND ');
}
function toCard(r: Row, talents: ClipCardRow['talents']): ClipCardRow { return { id: r.id, platformVideoId: r.platformVideoId, title: r.title, thumbnailUrl: r.thumbnailUrl, durationSeconds: r.durationSeconds, isShort: !!r.isShort, publishedAt: r.publishedAt === null ? null : new Date(r.publishedAt), language: r.language, clipChannel: { id: r.clipChannelId, displayName: r.clipChannelName, avatarUrl: r.clipChannelAvatar, platformChannelId: r.clipChannelPlatformId }, source: r.sourceStreamId && r.sourceStreamPlatform && r.sourceStreamVideoId ? { streamId: r.sourceStreamId, platform: r.sourceStreamPlatform, platformVideoId: r.sourceStreamVideoId, title: r.sourceStreamTitle ?? '' } : null, talents }; }
/** Native selection is explicit; no per-user filtering enters shared feeds. */
export function createD1ClipReadStore(binding: Binding): ClipReadStore {
    createD1Db(binding as AnyD1Database);
    const read = async <T>(sql: string, params: (string | number | null)[], maxRows: number): Promise<T[]> => {
        if (utf8.encode(JSON.stringify(params)).byteLength > 65536)
            throw Error('Clip input exceeds64KiB');
        return withD1YouTubeCommit(5000, async () => { const receipts = await binding.batch([binding.prepare(sql).bind(...params)]); if (!Array.isArray(receipts) || receipts.length !== 1 || utf8.encode(JSON.stringify(receipts)).byteLength > MAX_BYTES)
            throw Error('Invalid clip receipt size'); const r = receipts[0]!; if (r.success !== true || !Array.isArray(r.results) || r.results.length > maxRows || !Number.isSafeInteger(r.meta?.rows_read) || r.meta.rows_read < 0 || r.meta?.rows_written !== 0 || !Number.isSafeInteger(r.meta?.size_after) || r.meta.size_after < 0)
            throw Error('Invalid clip read receipt'); return r.results as T[]; }, currentQueryAbortSignal());
    };
    const decorate = async (rows: Row[]) => {
        if (!rows.length)
            return [];
        const talents = await read<{
            clipVideoId: string;
            id: string;
            slug: string;
            displayName: string;
            avatarUrl: string | null;
        }>(`SELECT t.clip_video_id AS clipVideoId,ch.id,ch.slug,ch.display_name AS displayName,ch.avatar_url AS avatarUrl FROM public__clip_video_talent t JOIN public__channel ch ON ch.id=t.channel_id WHERE t.clip_video_id IN(SELECT value FROM json_each(?)) ORDER BY t.is_primary DESC`, [JSON.stringify(rows.map(r => r.id))], 60000);
        const map = new Map<string, ClipCardRow['talents']>();
        for (const { clipVideoId, ...talent } of talents) {
            const items = map.get(clipVideoId) ?? [];
            items.push(talent);
            map.set(clipVideoId, items);
        }
        return rows.map(r => toCard(r, map.get(r.id) ?? []));
    };
    return {
        async getClipByPlatformId(platformVideoId) {
            const row = (await read<Row & {
                description: string | null;
                licenseNumber: string | null;
            }>(`SELECT ${card},v.description,v.license_number AS licenseNumber FROM public__clip_video v ${joins} WHERE ${visibility} AND v.platform IN('youtube','twitch') AND v.platform_video_id=?1 LIMIT 1`, [platformVideoId], 1))[0];
            if (!row)
                return null;
            const c = (await decorate([row]))[0]!;
            return { id: c.id, platform: 'youtube', platformVideoId: c.platformVideoId, title: c.title, description: row.description, thumbnailUrl: c.thumbnailUrl, durationSeconds: c.durationSeconds, isShort: c.isShort, publishedAt: row.publishedAt === null ? null : new Date(row.publishedAt), licenseNumber: row.licenseNumber, clipChannel: c.clipChannel, source: c.source, talents: c.talents };
        },
        async getClipChannelProfile(platformChannelId) {
            const row = (await read<Omit<ClipChannelProfile, 'clipCount'>>(`SELECT id,platform_channel_id AS platformChannelId,platform_handle AS platformHandle,display_name AS displayName,avatar_url AS avatarUrl,description,language,license_number AS licenseNumber FROM public__clip_channel WHERE platform_channel_id=? AND review_status='approved' LIMIT 1`, [platformChannelId], 1))[0];
            if (!row)
                return null;
            const count = (await read<{
                n: number;
            }>(`SELECT count(*) AS n FROM public__clip_video WHERE clip_channel_id=? AND status='visible'`, [row.id], 1))[0]?.n ?? 0;
            return { ...row, clipCount: count };
        },
        async getSourceStreamCard(streamId) {
            const r = (await read<{
                id: string;
                platform: string;
                platformVideoId: string;
                title: string;
                thumbnailUrl: string | null;
                actualStartAt: string | null;
                slug: string;
                displayName: string;
                avatarUrl: string | null;
            }>(`SELECT s.id,s.platform,s.platform_video_id AS platformVideoId,s.title,s.thumbnail_url AS thumbnailUrl,s.actual_start_at AS actualStartAt,c.slug,c.display_name AS displayName,c.avatar_url AS avatarUrl FROM public__stream s JOIN public__channel c ON c.id=s.channel_id WHERE s.id=? AND s.is_hidden=0 LIMIT 1`, [nativePublicIdentity(streamId)], 1))[0];
            if (!r)
                return null;
            return { id: r.id, platform: r.platform, platformVideoId: r.platformVideoId, title: r.title, thumbnailUrl: r.thumbnailUrl, actualStartAt: r.actualStartAt === null ? null : new Date(r.actualStartAt), channel: { slug: r.slug, displayName: r.displayName, avatarUrl: r.avatarUrl } };
        },
        async listTalentsWithClips() {
            return read<ClipTalentOption>(`SELECT ch.id,ch.slug,ch.display_name AS displayName,ch.avatar_url AS avatarUrl FROM public__channel ch WHERE ch.is_active=1 AND ch.review_status='approved' AND EXISTS(SELECT 1 FROM public__clip_video_talent t JOIN public__clip_video v ON v.id=t.clip_video_id JOIN public__clip_channel c ON c.id=v.clip_channel_id WHERE t.channel_id=ch.id AND ${visibility}) ORDER BY ch.debut_date ASC NULLS LAST,ch.display_name LIMIT 1001`, [], 1000);
        },
        async listClipsForStream(streamId, options = {}) {
            const { limit } = page({ limit: options.limit ?? 60 }), params: (string | number | null)[] = [nativePublicIdentity(streamId)], lang = options.languages?.length ? (params.push(JSON.stringify(options.languages)), ` AND c.language IN(SELECT value FROM json_each(?2))`) : '';
            const bound = params.push(limit);
            return decorate(await read<Row>(`SELECT ${card} FROM public__clip_video v ${joins} WHERE ${visibility} AND v.source_stream_id=?1${lang} ORDER BY ${order} LIMIT ?${bound}`, params, limit));
        },
        async listClipsForTalent(channelId, options = {}) {
            const { limit, offset } = page(options), params: (string | number | null)[] = [nativePublicIdentity(channelId)], lang = options.languages?.length ? (params.push(JSON.stringify(options.languages)), ` AND c.language IN(SELECT value FROM json_each(?2))`) : '';
            const lp = params.push(limit + 1), op = params.push(offset);
            // Drive the existing channel/talent index before pagination. A correlated
            // EXISTS over the global feed scans unrelated clips for a sparse talent.
            const rows = await read<Row>(`WITH clip_page AS MATERIALIZED(SELECT v.id FROM public__clip_video_talent t CROSS JOIN public__clip_video v CROSS JOIN public__clip_channel c WHERE t.channel_id=?1 AND v.id=t.clip_video_id AND c.id=v.clip_channel_id AND ${visibility}${lang} ORDER BY ${order} LIMIT ?${lp} OFFSET ?${op}) SELECT ${card} FROM clip_page p JOIN public__clip_video v ON v.id=p.id ${joins} ORDER BY ${order}`, params, limit + 1);
            return { clips: await decorate(rows.slice(0, limit)), hasNext: rows.length > limit };
        },
        async listClipsForClipChannel(clipChannelId, options = {}) {
            const { limit, offset } = page(options), rows = await read<Row>(`SELECT ${card} FROM public__clip_video v ${joins} WHERE ${visibility} AND v.clip_channel_id=?1 ORDER BY ${order} LIMIT ?2 OFFSET ?3`, [nativePublicIdentity(clipChannelId), limit + 1, offset], limit + 1);
            return { clips: await decorate(rows.slice(0, limit)), hasNext: rows.length > limit };
        },
        async listSiblingClips(sourceStreamId, excludeClipId, limit = 8) {
            if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000)
                throw Error('Invalid sibling clip bound');
            return decorate(await read<Row>(`SELECT ${card} FROM public__clip_video v ${joins} WHERE ${visibility} AND v.source_stream_id=?1 AND v.id<>?2 ORDER BY v.published_at DESC NULLS FIRST LIMIT ?3`, [nativePublicIdentity(sourceStreamId), nativePublicIdentity(excludeClipId), limit], limit));
        },
        async listClips(filters = {}, options = {}) {
            const { limit, offset } = page(options), params: (string | number | null)[] = [], where = filterSQL(filters, params);
            const lp = params.push(limit), op = params.push(offset);
            const rows = await read<Row>(`WITH clip_page AS MATERIALIZED(SELECT v.id,count(*)OVER() AS total FROM public__clip_video v JOIN public__clip_channel c ON c.id=v.clip_channel_id WHERE ${where} ORDER BY ${order} LIMIT ?${lp} OFFSET ?${op}) SELECT ${card},p.total FROM clip_page p JOIN public__clip_video v ON v.id=p.id ${joins} ORDER BY ${order}`, params, limit);
            const total = rows[0]?.total ?? (offset > 0 ? (await read<{
                total: number;
            }>(`SELECT count(*) AS total FROM public__clip_video v JOIN public__clip_channel c ON c.id=v.clip_channel_id WHERE ${where}`, params.slice(0, -2), 1))[0]?.total ?? 0 : 0);
            return { clips: await decorate(rows), hasNext: offset + limit < total, total };
        },
    };
}
