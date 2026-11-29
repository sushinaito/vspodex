import { QueryDeadlineError } from '@tsukimi/db';
import { D1DeadlineError } from '@tsukimi/db/d1';
import { remoteD1Failure, type RemoteD1Failure } from '@tsukimi/db/d1/remote';

/**
 * A bounded database operation on the fetch path expired — in practice the
 * quota admission that precedes every YouTube request. The provider request it
 * guarded was never sent, so the failure says nothing about the channel.
 * PostgreSQL raises QueryDeadlineError and native D1 raises D1DeadlineError.
 */
export function isTransientAdmissionFailure(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === 'object' && !seen.has(current);) {
    if (current instanceof QueryDeadlineError || current instanceof D1DeadlineError) return true;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * The database could not answer: a transient admission failure as above, or a
 * D1 remote call that never got a database answer (also along the cause
 * chain) — the connection failed, a gateway answered 5xx instead of the
 * bridge, or the bridge answered 503 because D1 gave it no answer. A D1 remote
 * call the database answered and rejected (a trigger's RAISE, a constraint) is
 * not one, nor is a persistent error (a missing function, a malformed
 * acknowledgement or envelope): each would only repeat,
 * so its callers keep their failure handling and its backoff (Oct 26: since
 * #1561 a rejected finish held its claim and paid for a fresh check every
 * 3-minute lease, ~2,400 YouTube units a day per account).
 */
export function isUnansweredDatabaseFailure(error: unknown): boolean {
  if (isTransientAdmissionFailure(error)) return true;
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === 'object' && !seen.has(current);) {
    if (unansweredRemoteD1(remoteD1Failure(current))) return true;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function unansweredRemoteD1(receipt: Readonly<RemoteD1Failure> | undefined): boolean {
  if (!receipt) return false;
  if (receipt.stage === 'transport') return true;
  return (receipt.stage === 'http' || receipt.stage === 'content-type') && receipt.httpStatus !== null && receipt.httpStatus >= 500;
}

/** The fixed message of the one business refusal; it crosses with no code on its receipt. */
const SHARED_DENIED = 'D1_ERROR: app_youtube_feature_shared_denied: SQLITE_CONSTRAINT';

function refusedOrCutOff(error: object): boolean {
  const receipt = remoteD1Failure(error);
  if (receipt?.stage === 'decode') return true;
  return receipt?.stage === 'database' && receipt.code === null && (error as Error).message !== SHARED_DENIED;
}

/**
 * A failure on the D1 side: the database never answered, its answer was cut off
 * on the way back, or it refused a statement with no fixed diagnosis. A restart
 * would only meet any of these again. A definite refusal (a fixed code on the
 * receipt, or the shared denial) is a local answer and is not one. A cut-off
 * answer counts here but not as unanswered above, so external-live keeps its
 * failure backoff. Native D1 only: on PostgreSQL the watchdog's probe opens a
 * fresh connection and can still tell the two apart. An error whose cause
 * cannot be read counts as local, because this runs in the poll tick's catch.
 */
export function isDatabaseSideFailure(error: unknown): boolean {
  try {
    if (isUnansweredDatabaseFailure(error)) return true;
    const seen = new Set<unknown>();
    for (let current = error; current && typeof current === 'object' && !seen.has(current);) {
      if (refusedOrCutOff(current)) return true;
      seen.add(current);
      current = (current as { cause?: unknown }).cause;
    }
  } catch { /* A throwing accessor: nothing here may end the poll loop. */ }
  return false;
}

/**
 * After a qualifying failure, one early retry; if that retry fails too, the
 * ordinary cadence applies before another can be granted. A failed attempt
 * normally stamps last_polled_at, so the link waits a whole interval; two
 * unlucky admission deadlines in a row then outlast the freshness grace and
 * raise the sitewide stale banner for a healthy channel. The first such
 * failure leaves the link due instead, and the next one takes the ordinary
 * cadence. Continuing deadlines alternate retry and cadence, so a link that
 * keeps failing is attempted at most twice per interval.
 *
 * "Due" is not a promise of the next tick: the link keeps its place at the head
 * of the oldest-due queue, but selection still waits for a quota pacer slot,
 * and every request still needs a fresh admission, so a retry cannot spend
 * outside the background allowance. State is per process and roster-sized;
 * losing it on restart costs at most one more retry per link. At capacity a new
 * link is refused rather than forgetting others: forgetting would hand spent
 * allowances back and remove the per-link bound.
 */
export function createPollEarlyRetry(maxPending = 2000) {
  const pending = new Set<string>();
  return {
    /** Call once per failed fetch. True means: do not advance last_polled_at. */
    grant(linkId: string, error: unknown): boolean {
      if (pending.delete(linkId) || !isTransientAdmissionFailure(error)) return false;
      if (pending.size >= maxPending) return false;
      pending.add(linkId);
      return true;
    },
    /** Any other fetch outcome ends the streak and restores the allowance. */
    settle(linkId: string): void {
      pending.delete(linkId);
    },
  };
}
