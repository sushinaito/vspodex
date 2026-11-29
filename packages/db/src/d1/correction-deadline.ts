/** The corrections fence. The worker's corrections binding ends every D1 batch
 * with CORRECTION_FENCE_SQL. Its INSTEAD OF trigger
 * (scripts/d1-migration/correction-deadline-schema.mjs) aborts the whole batch
 * when D1 runs it after the deadline, or for an owner other than the process
 * that holds the corrections writer, so a batch can commit only before its
 * deadline and only while its process owns the writer, however long D1 queued
 * it. A batch that passes renews its owner's lease. */
export const CORRECTION_FENCE_SQL = 'INSERT INTO app_correction_fence(deadline_ms,owner) VALUES(?1,?2)';
/** The longest fence window the D1 bridge accepts, measured from the request's
 * signed issue time: a deadline further out is refused before D1 runs anything. */
export const CORRECTION_DEADLINE_MAX_WINDOW_MS = 60_000;
/** A writer owner: a process's random UUID. The bridge refuses any other shape. */
export const CORRECTION_WRITER_OWNER = /^[a-z0-9-]{1,64}$/;
/** The owner the fence probe names. No process ever claims it. */
export const CORRECTION_PROBE_OWNER = 'probe';
/** The owner renews its lease every minute; a lease this old may be taken over. */
export const CORRECTION_WRITER_STALE_MS = 300_000;
const NOW_MS = "CAST(unixepoch('subsec')*1000 AS INTEGER)";
/** Released processes, kept this long: past any claim's fence window (the bridge accepts at most 60 s), so no
 * claim of a released process can still commit once its row is pruned. */
export const CORRECTION_WRITER_REVOKED_KEEP_MS = 3_600_000;
/** Take the writer over: from itself, from a released lease (claimed_ms 0) or from a stale one, never from a healthy
 * owner, and never for a process that released (a claim of it that D1 runs after its release takes nothing). */
export const CORRECTION_WRITER_TAKEOVER_SQL = `UPDATE app_correction_writer SET owner=?1,claimed_ms=${NOW_MS} WHERE id=1 AND NOT EXISTS(SELECT 1 FROM app_correction_writer_revoked WHERE owner=?1) AND (owner=?1 OR claimed_ms<${NOW_MS}-?2)`;
/** Renew this process's own lease. */
export const CORRECTION_WRITER_RENEW_SQL = `UPDATE app_correction_writer SET claimed_ms=${NOW_MS} WHERE id=1 AND owner=?1`;
/** Release, part 1: revoke this process, durably, whether or not it holds the lease (a startup claim of unknown
 * outcome may still be queued). */
export const CORRECTION_WRITER_REVOKE_SQL = `INSERT INTO app_correction_writer_revoked(owner,revoked_ms) VALUES(?1,${NOW_MS}) ON CONFLICT(owner) DO UPDATE SET revoked_ms=excluded.revoked_ms`;
/** Release, part 2: hand this process's own lease over: the terminal owner 'released' ends its authority at once (its
 * late batches are refused) and is free for the next taker. Never another process's lease. */
export const CORRECTION_WRITER_RELEASE_SQL = "UPDATE app_correction_writer SET owner='released',claimed_ms=0 WHERE id=1 AND owner=?1";
/** Release, part 3: forget revocations older than CORRECTION_WRITER_REVOKED_KEEP_MS. */
export const CORRECTION_WRITER_REVOKED_PRUNE_SQL = `DELETE FROM app_correction_writer_revoked WHERE revoked_ms<${NOW_MS}-${CORRECTION_WRITER_REVOKED_KEEP_MS}`;
/** The release batch (on shutdown, a failed startup or a clean close), atomic, on the unfenced binding: a fence would
 * refuse the batch that ends its own ownership. */
export function correctionWriterReleaseStatements<S>(binding:{prepare(sql:string):{bind(...values:unknown[]):S}&S},owner:string):S[] {
  return [binding.prepare(CORRECTION_WRITER_REVOKE_SQL).bind(owner),binding.prepare(CORRECTION_WRITER_RELEASE_SQL).bind(owner),binding.prepare(CORRECTION_WRITER_REVOKED_PRUNE_SQL)];
}
export const CORRECTION_WRITER_OWNER_SQL = 'SELECT owner FROM app_correction_writer WHERE id=1';
