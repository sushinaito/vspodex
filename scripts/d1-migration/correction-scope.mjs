import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';

/** Streams the corrections writer may change: live, scheduled, or ended within
 * the last seven days, so reviewers can fix recent VODs as the old Cursor and
 * stream-health automation did. Timestamps compare as canonical UTC text; the
 * end time falls back to the start when a provider never reported one. Keep in
 * step with CORRECTION_STATUS_SCOPE in packages/db/src/d1/correction-tools.ts. */
/** The original live/scheduled scope, kept byte-identical for reviewed baselines. */
export const legacyStatusScope=s=>`${s}.status IN('live','scheduled')`;
export const CORRECTION_ENDED_WINDOW='-7 days';
// A definite boolean: an ended stream with no date at all is out of scope (never NULL, which NOT would not reject).
export const correctionStatusScope=s=>`(${s}.status IN('live','scheduled') OR coalesce((${s}.status='ended' AND substr(replace(coalesce(${s}.actual_end_at,${s}.actual_start_at,${s}.scheduled_start_at),' ','T'),1,19)>=strftime('%Y-%m-%dT%H:%M:%S',substr(${INGEST_CLOCK_SQL},1,19),'${CORRECTION_ENDED_WINDOW}')),0))`;
