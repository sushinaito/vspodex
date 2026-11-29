import { currentQueryAbortSignal } from '@tsukimi/db';
import { withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { SubtitleObjectMetadata } from '@tsukimi/db/subtitle-objects';
import type { NativeWebBinding } from '@/lib/db/native-web-context';
import { MAX_REPORTS_PER_VIDEO, MAX_REPORTS_PER_PROFILE, MAX_REPORTS_TOTAL, type SubtitleFeedbackOutcome, type SubtitleFeedbackStore } from './feedback-store';
import { subtitleJsonbText } from './jsonb-feedback-text';

type Statement = ReturnType<NativeWebBinding['prepare']>;
type Value = string | number | null;
const utf8 = new TextEncoder(), decoder = new TextDecoder();
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
// 0090's UTC-day ceiling on private-object bytes downloaded for reports.
const MAX_DOWNLOAD_BYTES = 8_388_608;
const feedback = 'public__subtitle_cue_feedback';

// Shared bindings: ?1 platform ?2 video ?3 language ?4 revision ?5 start ?6 end ?7 profile ?8 reason.
const columns = 'revision,source_lang,model,cues,payload_key,payload_sha256,payload_bytes,cue_count';
const key = 'platform=?1 AND platform_video_id=?2 AND target_lang=?3 AND revision=?4';
/** Current revision first, then retained history; the source report's own moderation predicate. */
const track = `WITH rev AS MATERIALIZED(SELECT ${columns} FROM public__subtitle_track WHERE ${key}
  UNION ALL SELECT ${columns} FROM public__subtitle_track_revision WHERE ${key} LIMIT 1),
  track AS MATERIALIZED(SELECT * FROM rev WHERE EXISTS(SELECT 1 FROM public__stream s JOIN public__channel c ON c.id=s.channel_id
    WHERE s.platform=?1 AND s.platform_video_id=?2 AND s.is_hidden=0 AND s.is_members_only=0 AND c.is_active=1 AND c.review_status='approved'))`;
/** PostgreSQL int4 input of one jsonb_to_recordset member: NULL when absent, the
 * integer, or text 'x' where PostgreSQL raises. Only signed decimal digits are
 * admitted. A scale-zero exponent number (1e3, which JSONB itself stores as
 * 1000) and PostgreSQL 16's 0x/0o/0b and digit-underscore strings are refused
 * as errors rather than guessed through a permissive CAST. */
function int4Sql(doc: string, path: string) {
  const value = `json_extract(${doc},${path})`, text = `trim(${value},char(9,10,11,12,13,32))`;
  const digits = `CASE WHEN substr(${text},1,1) IN('+','-') THEN substr(${text},2) ELSE ${text} END`;
  return `CASE coalesce(json_type(${doc},${path}),'null') WHEN 'null' THEN NULL WHEN 'integer' THEN ${value}
    WHEN 'text' THEN CASE WHEN ${digits}<>'' AND ${digits} NOT GLOB '*[^0-9]*' AND length(ltrim(${digits},'0'))<=10 THEN CAST(${text} AS INTEGER) ELSE 'x' END ELSE 'x' END`;
}
const raises = (value: string) => `(typeof(${value}) NOT IN('null','integer') OR ${value} NOT BETWEEN -2147483648 AND 2147483647)`;
const start = int4Sql('j.value', "'$.s'"), end = int4Sql('j.value', "'$.e'");
const already = `EXISTS(SELECT 1 FROM ${feedback} f WHERE f.user_id=?7 AND f.platform=?1 AND f.platform_video_id=?2 AND f.target_lang=?3
  AND f.track_revision=?4 AND f.cue_start_ms=?5 AND f.cue_end_ms=?6 AND f.reason=?8)`;
const onVideo = `(SELECT count(*) FROM ${feedback} WHERE user_id=?7 AND platform=?1 AND platform_video_id=?2 AND target_lang=?3)`;
const total = `(SELECT count(*) FROM ${feedback} WHERE user_id=?7)`, totalRows = `(SELECT count(*) FROM ${feedback})`;
/** One bounded read. Every element is coerced (PostgreSQL raises on any bad
 * record, not only the chosen one) but only the first matching cue's two text
 * members leave the database. The account's two ceilings are sampled only while
 * a report is still possible; ?9 adds the table-wide one, which an object-only
 * first attempt must decide before any download. */
const prepare = `${track},scan AS MATERIALIZED(SELECT count(*)FILTER(WHERE j.type<>'object' OR ${raises(start)} OR ${raises(end)}) AS bad,
    min(j.key)FILTER(WHERE ${start}=?5 AND ${end}=?6) AS at FROM track t,json_each(t.cues) j WHERE json_type(t.cues)='array')
  SELECT t.revision IS NOT NULL AS track,json_type(t.cues) AS root,scan.bad,scan.at,
    t.cues->('$['||scan.at||'].ja') AS ja,t.cues->('$['||scan.at||'].zh') AS zh,
    t.payload_key AS payloadKey,t.payload_sha256 AS payloadSha256,t.payload_bytes AS payloadBytes,t.cue_count AS cueCount,${already} AS already,
    CASE WHEN t.revision IS NOT NULL AND (t.cues IS NULL OR scan.at IS NOT NULL) AND NOT ${already}
      THEN json_array(${onVideo},${total},CASE WHEN ?9 AND t.cues IS NULL THEN ${totalRows} END) END AS usage
  FROM scan LEFT JOIN track t ON 1`;
// Commit bindings: ?9 source text ?10 translated text, then the prepared cue
// (?11 s path ?12 e path ?13 ja path ?14 ja ?15 zh path ?16 zh) or ?11 object hash.
const same = {
  inline: `coalesce(${int4Sql('t.cues', '?11')}=?5 AND ${int4Sql('t.cues', '?12')}=?6 AND t.cues->?13 IS ?14 AND t.cues->?15 IS ?16,0)`,
  object: 'coalesce(t.cues IS NULL AND t.payload_sha256 IS ?11,0)',
};
const status = (kind: keyof typeof same) => `${track} SELECT t.revision IS NOT NULL AS track,${same[kind]} AS same,${already} AS already,
  ${onVideo} AS on_video,${total} AS total,${totalRows} AS total_rows FROM (SELECT 1) LEFT JOIN track t ON 1`;
// Built per call: the ceilings come from the selector module that imports this one.
const insert = (kind: keyof typeof same) => `${track} INSERT INTO ${feedback}(user_id,platform,platform_video_id,target_lang,track_revision,source_lang,model,cue_start_ms,cue_end_ms,source_text,translated_text,reason)
  SELECT ?7,?1,?2,?3,t.revision,t.source_lang,t.model,CAST(?5 AS INTEGER),CAST(?6 AS INTEGER),?9,?10,?8 FROM track t
  WHERE ${same[kind]} AND NOT ${already} AND ${onVideo}<${MAX_REPORTS_PER_VIDEO} AND ${total}<${MAX_REPORTS_PER_PROFILE} AND ${totalRows}<${MAX_REPORTS_TOTAL}
  RETURNING id`;
// reserve_subtitle_feedback_download: never rewind the day, never exceed it.
const reserve = `INSERT INTO public__subtitle_feedback_download_budget AS b(singleton,day,bytes) VALUES(1,date('now'),CAST(?1 AS INTEGER))
  ON CONFLICT(singleton) DO UPDATE SET day=excluded.day,bytes=(CASE WHEN b.day=excluded.day THEN b.bytes ELSE 0 END)+excluded.bytes
  WHERE b.day<=excluded.day AND (CASE WHEN b.day=excluded.day THEN b.bytes ELSE 0 END)+excluded.bytes<=${MAX_DOWNLOAD_BYTES} RETURNING bytes`;

function identity(value: string) {
  if (typeof value !== 'string' || !uuid.test(value)) throw Error('Invalid subtitle feedback identity');
  return value.toLowerCase();
}
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const capped = (usage: (number | null)[]) => Number(usage[0]) >= MAX_REPORTS_PER_VIDEO || Number(usage[1]) >= MAX_REPORTS_PER_PROFILE || Number(usage[2]) >= MAX_REPORTS_TOTAL;
const flag = (value: unknown): value is 0 | 1 => value === 0 || value === 1;
/** The decoded object cue's int4 input: the same decimal-only subset as int4Sql. */
function int4(value: unknown): number | null {
  if (value == null) return null;
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^[\t-\r ]*[+-]?\d+[\t-\r ]*$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < -2147483648 || n > 2147483647) throw Error('Subtitle cue time is not a PostgreSQL integer');
  return n;
}
/** JSONB cannot hold NUL or an unpaired surrogate; PostgreSQL rejects the whole document. */
function sound(value: unknown): boolean {
  if (typeof value === 'string') return !value.includes('\0') && decoder.decode(utf8.encode(value)) === value;
  return value === null || typeof value !== 'object' || Object.entries(value).every(([name, member]) => sound(name) && sound(member));
}
function snapshot(raw: string | null) {
  const text = subtitleJsonbText(raw);
  if (!sound(text)) throw Error('Subtitle cue text is not PostgreSQL text');
  return text;
}

/** Native cue reports: one bounded read that projects only the chosen cue, then
 * one atomic batch that re-reads the pre-write status (revision, moderation,
 * that exact cue, duplicate and all three ceilings) and performs the insert
 * guarded by the same predicates. D1 serializes batches, so no advisory lock
 * is needed. An unknown or inconsistent receipt throws; nothing is replayed. */
export function createD1SubtitleFeedbackStore(binding: NativeWebBinding): SubtitleFeedbackStore {
  /** One batch is one D1 transaction; every statement shares the same bindings. */
  async function run(statements: string[], params: Value[]) {
    if (utf8.encode(JSON.stringify(params)).length > 65536) throw Error('Subtitle feedback input exceeds64KiB');
    const prepared: Statement[] = statements.map(sql => binding.prepare(sql).bind(...params));
    const receipts = await withD1YouTubeCommit(5000, () => binding.batch(prepared), currentQueryAbortSignal());
    if (!Array.isArray(receipts) || receipts.length !== prepared.length || utf8.encode(JSON.stringify(receipts)).length > 65536
      || receipts.some(r => r?.success !== true || !Array.isArray(r.results) || r.results.length > 1
        || !count(r.meta?.rows_read) || !count(r.meta?.rows_written) || !count(r.meta?.size_after))) throw Error('Invalid subtitle feedback receipt; do not retry');
    return receipts;
  }
  type Receipt = Awaited<ReturnType<typeof run>>[number];
  function read<T>(receipt: Receipt): T {
    if (receipt.results.length !== 1 || receipt.meta.rows_written !== 0) throw Error('Invalid subtitle feedback read receipt; do not retry');
    return receipt.results[0] as T;
  }
  /** A returned row and its committed write must agree, in both directions. */
  function wrote(receipt: Receipt): boolean {
    const written = receipt.results.length === 1;
    if (written ? receipt.meta.changes !== 1 || receipt.meta.rows_written < 1 : receipt.meta.changes !== 0 || receipt.meta.rows_written !== 0)
      throw Error('Unknown subtitle feedback write acknowledgement; do not retry');
    return written;
  }
  return {
    async attempt(profileId, input, objectCue = null, objectHash = null) {
      const base: Value[] = [input.platform, input.videoId, input.targetLang, identity(input.trackRevision), input.cueStartMs, input.cueEndMs, identity(profileId), input.reason];
      const p = read<{
        track: unknown; root: string | null; bad: unknown; at: number | null; ja: string | null; zh: string | null;
        payloadKey: string; payloadSha256: string; payloadBytes: number; cueCount: number; already: unknown; usage: string | null;
      }>((await run([prepare], [...base, objectCue ? 0 : 1]))[0]!);
      if (!flag(p.track) || !flag(p.already) || !count(p.bad)) throw Error('Invalid subtitle feedback preparation; do not retry');
      const external = p.track === 1 && p.root === null;
      const object: SubtitleObjectMetadata | null = external ? { payloadKey: p.payloadKey, payloadSha256: p.payloadSha256, payloadBytes: p.payloadBytes, cueCount: p.cueCount } : null;
      const sampled: unknown = JSON.parse(p.usage ?? '[null,null,null]');
      if (!Array.isArray(sampled) || sampled.length !== 3 || !sampled.every(n => n === null || count(n))) throw Error('Invalid subtitle feedback usage; do not retry');
      const outcome = (found: boolean, inserted: boolean, duplicate: 0 | 1, usage: (number | null)[] = sampled, visible = object): SubtitleFeedbackOutcome[] =>
        [{ found, inserted, already: duplicate === 1, on_video: usage[0] ?? null, total: usage[1] ?? null, total_rows: usage[2] ?? null, object: visible }];
      let texts: [string, string], cue: Value[];
      if (p.track === 0) return outcome(false, false, p.already);
      if (external) {
        // Metadata only: the action declines a duplicate or capped report before any download.
        if (!objectCue && p.already === 0 && !sampled.every(count)) throw Error('Invalid subtitle feedback usage; do not retry');
        if (!objectCue || objectHash !== p.payloadSha256) return outcome(false, false, p.already);
        if (typeof objectCue !== 'object' || Array.isArray(objectCue) || !sound(objectCue)) throw Error('Subtitle object cue is not a PostgreSQL record');
        const member = objectCue as Record<string, unknown>, s = int4(member.s), e = int4(member.e);
        if (s !== input.cueStartMs || e !== input.cueEndMs) return outcome(false, false, p.already);
        texts = [snapshot(JSON.stringify(member.ja) ?? null), snapshot(JSON.stringify(member.zh) ?? null)];
        cue = [objectHash];
      } else {
        if (p.root !== 'array' || p.bad !== 0) throw Error('Subtitle cues are not a PostgreSQL recordset');
        if (p.at === null) return outcome(false, false, p.already);
        if (!count(p.at)) throw Error('Invalid subtitle feedback preparation; do not retry');
        texts = [snapshot(p.ja), snapshot(p.zh)];
        const path = `$[${p.at}]`;
        cue = [path + '.s', path + '.e', path + '.ja', p.ja, path + '.zh', p.zh];
      }
      // A duplicate, or an account already at a ceiling, is answered from this snapshot without a write.
      if (p.already === 1 || capped(sampled)) return outcome(true, false, p.already);
      const kind = external ? 'object' : 'inline';
      const receipts = await run([status(kind), insert(kind)], [...base, ...texts, ...cue]);
      const before = read<{ track: unknown; same: unknown; already: unknown; on_video: number; total: number; total_rows: number }>(receipts[0]!);
      const inserted = wrote(receipts[1]!), usage = [before.on_video, before.total, before.total_rows];
      if (!flag(before.track) || !flag(before.same) || !flag(before.already) || !usage.every(count)
        || inserted && !uuid.test(String((receipts[1]!.results[0] as { id?: unknown }).id))
        || inserted !== (before.track === 1 && before.same === 1 && before.already === 0 && !capped(usage)))
        throw Error('Unknown subtitle feedback outcome; do not retry');
      // Hidden, members-only or retention-deleted since the read: the source's "not found".
      if (before.track === 0) return outcome(false, false, before.already, usage, null);
      if (before.same === 0) throw Error('Subtitle revision changed before commit; do not retry');
      return outcome(true, inserted, before.already, usage);
    },
    async reserveDownload(bytes) {
      if (!Number.isInteger(bytes) || bytes < 2 || bytes > MAX_DOWNLOAD_BYTES) return false;
      const receipt = (await run([reserve], [bytes]))[0]!;
      if (!wrote(receipt)) return false;
      const charged = (receipt.results[0] as { bytes?: unknown }).bytes;
      if (!count(charged) || charged < bytes || charged > MAX_DOWNLOAD_BYTES) throw Error('Invalid subtitle download reservation; do not retry');
      return true;
    },
  };
}
