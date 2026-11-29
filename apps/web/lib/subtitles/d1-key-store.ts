import { withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { NativeWebBinding } from '@/lib/db/native-web-context';
const utf8 = new TextEncoder();
/** Tiny key projections only. Never load cue arrays to decorate stream cards. */
export function createD1SubtitleKeyStore(binding: NativeWebBinding) {
    async function read(sql: string): Promise<{
        platform: string;
        videoId: string;
    }[]> {
        const receipts = await withD1YouTubeCommit(5000, () => binding.batch([binding.prepare(sql)]));
        if (!Array.isArray(receipts) || receipts.length !== 1 || receipts[0]?.success !== true || !Array.isArray(receipts[0].results) || utf8.encode(JSON.stringify(receipts)).length > 2 * 1024 * 1024 || !Number.isSafeInteger(receipts[0].meta?.rows_read) || receipts[0].meta.rows_read < 0 || receipts[0].meta.rows_written !== 0 || !Number.isSafeInteger(receipts[0].meta?.size_after) || receipts[0].meta.size_after < 0 || receipts[0].results.some(r => !r || typeof r !== 'object' || !('platform' in r) || typeof r.platform !== 'string' || !('videoId' in r) || typeof r.videoId !== 'string'))
            throw Error('Invalid native subtitle key receipt');
        return receipts[0].results as {
            platform: string;
            videoId: string;
        }[];
    }
    return {
        tracks: () => read('SELECT platform,platform_video_id AS videoId FROM public__subtitle_track'),
        // A solo stream 'waiting' for plan capacity may never run, so it gets no pending pill.
        jobs: () => read("SELECT platform,platform_video_id AS videoId FROM public__subtitle_job_status WHERE updated_at>(strftime('%Y-%m-%dT%H:%M:%f','now','-2 days')||'000Z') AND stage<>'waiting'"),
    };
}
