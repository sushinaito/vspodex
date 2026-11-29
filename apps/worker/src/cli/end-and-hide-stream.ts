import {
  assertOperatorRepairStore, canonicalInstant, operatorText, YOUTUBE_VIDEO_ID,
  type EndAndHideStore, type GhostStream,
} from '../lib/commands/operator-repair-store';
import { createPostgresEndAndHideStore } from '../lib/commands/postgres-operator-repairs';
import { emitRepair, refuse, shellWord, unknownOutcome, type RepairRefusal } from './operator-repair-output';

/**
 * Manual repair for a ghost live YouTube stream: one strict mode never ends
 * because the video went unlisted/private or was deleted after it ended
 * (docs/runbook-youtube-status.md, "Manual end of a ghost live stream"):
 *
 *   tsukimi-worker end-and-hide-stream --video-id <id>                       # inspect
 *   tsukimi-worker end-and-hide-stream --video-id <id> --end-at <instant> --evidence "<what the watch page showed>" [--apply]
 *
 * PostgreSQL by default; the native D1 store when WORKER_DATABASE_BACKEND=d1.
 * Read the watch page first (isLiveNow, endTimestamp, isUnlisted): `--end-at`
 * is its endTimestamp and `--evidence` records what was seen. The change is
 * the documented one, in one transaction (PostgreSQL: under the
 * youtube-stream advisory lock) or one batch: status ended at `--end-at`,
 * youtube_evidence 2, concurrent_viewers NULL, hidden as upstream_gone (which
 * the snapshot writer clears if the archive reappears public), and one
 * live→ended status history row. Only a visible live row with a stored start
 * and no recorded end qualifies; a scheduled waiting room (even unlisted) or a
 * hidden row is never touched. Every guard is re-checked inside the change.
 */
const USAGE = 'usage: --video-id <YouTube video id> [--end-at <ISO instant> --evidence "<observation>" [--apply]]';
const invalid = () => new Error('Invalid end-and-hide-stream argument; ' + USAGE);

export function parseEndAndHideStreamArgs(args: readonly string[]): { videoId: string; endAt: string | null; evidence: string | null; apply: boolean } {
  let videoId: string | undefined, endAt: string | undefined, evidence: string | undefined, apply = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--video-id' && videoId === undefined && i + 1 < args.length) videoId = args[++i];
    else if (key === '--end-at' && endAt === undefined && i + 1 < args.length) endAt = args[++i];
    else if (key === '--evidence' && evidence === undefined && i + 1 < args.length) evidence = args[++i];
    else if (key === '--apply' && !apply) apply = true;
    else throw invalid();
  }
  // A plan always carries both the provider end and the observation behind it.
  if (!videoId || !YOUTUBE_VIDEO_ID.test(videoId) || (endAt === undefined) !== (evidence === undefined) || (apply && endAt === undefined)) throw invalid();
  try {
    return endAt === undefined ? { videoId, endAt: null, evidence: null, apply }
      : { videoId, endAt: canonicalInstant(endAt, '--end-at'), evidence: operatorText(evidence, '--evidence', 12), apply };
  } catch (error) {
    throw new Error(`Invalid end-and-hide-stream argument: ${(error as Error).message}; ${USAGE}`);
  }
}

/** The documented repair's guards, in the order they are reported. Pure: the caller supplies the database clock. */
export function checkEndAndHide(stream: GhostStream, databaseNow: string, endAt: string | null): RepairRefusal | null {
  if (stream.status !== 'live') return { rule: 'not-live',
    reason: `the row is ${stream.status}; only a live row is repaired (a scheduled waiting room, even unlisted, stays untouched)` };
  if (stream.isHidden) return { rule: 'hidden', reason: `the row is already hidden (${stream.hiddenReason ?? 'moderator'}); a moderator hide or no-show is never changed here` };
  if (stream.youtubeEvidence >= 2) return { rule: 'end-evidence-recorded', reason: 'a provider end is already recorded for this row' };
  if (stream.actualStartAt === null) return { rule: 'no-start', reason: 'the row has no stored start, so a provider-evidenced end cannot be recorded' };
  if (endAt === null) return null;
  // Canonical UTC text compares in time order.
  if (endAt < stream.actualStartAt) return { rule: 'end-before-start', reason: `--end-at ${endAt} is before the stored start ${stream.actualStartAt}` };
  if (endAt > databaseNow) return { rule: 'end-in-future', reason: `--end-at ${endAt} is after the database time ${databaseNow}` };
  return null;
}

export async function runEndAndHideStream({ store, args = process.argv.slice(3), signal }: {
  store?: EndAndHideStore;
  args?: string[];
  signal?: AbortSignal;
} = {}) {
  const { videoId, endAt, evidence, apply } = parseEndAndHideStreamArgs(args);
  const repairs = store ?? createPostgresEndAndHideStore();
  assertOperatorRepairStore('endAndHide', repairs);
  const inspect = `tsukimi-worker end-and-hide-stream --video-id ${videoId}`;
  const emit = (result: Record<string, unknown>) => emitRepair('endAndHideStream', { status: result.status, storage: repairs.endAndHideStorage, videoId, ...result });
  const { stream, databaseNow } = await repairs.inspect(videoId, signal);
  if (!stream) {
    const refusal = { rule: 'not-found', reason: `no YouTube stream row has video ID ${videoId}` };
    return refuse(emit({ status: 'refused', databaseNow, current: null, refused: refusal, next: 'Nothing was written.' }), 'end-and-hide-stream', refusal);
  }
  const blocked = checkEndAndHide(stream, databaseNow, endAt);
  if (endAt === null) return emit({ status: 'current', databaseNow, current: stream, blockedBy: blocked,
    next: blocked ? 'This row does not qualify for the repair.'
      : `If the watch page shows the stream ended and is not public: ${inspect} --end-at <endTimestamp> --evidence "<what the page showed>", then add --apply.` });
  const planned = { status: 'ended', actualEndAt: endAt, youtubeEvidence: 2, concurrentViewers: null, isHidden: true, hiddenReason: 'upstream_gone',
    history: { from: 'live', to: 'ended' } };
  const base = { databaseNow, current: stream, planned, evidence };
  if (blocked) return refuse(emit({ status: 'refused', ...base, refused: blocked, next: 'Nothing was written.' }), 'end-and-hide-stream', blocked);
  if (!apply) return emit({ status: 'planned', ...base, apply: `${inspect} --end-at ${endAt} --evidence ${shellWord(evidence!)} --apply`,
    next: 'Nothing was written. Review the plan, then run the apply command once.' });
  let result: Awaited<ReturnType<EndAndHideStore['apply']>>;
  try {
    result = await repairs.apply({ streamId: stream.streamId, videoId, endAt }, signal);
  } catch (cause) {
    return unknownOutcome(emit({ status: 'unknown', ...base, next: `Do not repeat it blindly; inspect first: ${inspect}` }), 'end-and-hide-stream', inspect, cause);
  }
  if (!result) {
    const refusal = { rule: 'changed-since-inspect', reason: 'the row changed after this command read it and no longer qualifies' };
    return refuse(emit({ status: 'refused', ...base, refused: refusal, next: `Nothing was written. Inspect: ${inspect}` }), 'end-and-hide-stream', refusal);
  }
  return emit({ status: 'applied', ...base, after: result.stream, historyRows: result.historyRows,
    next: 'Ended and hidden as upstream_gone. If the archive later appears public, the snapshot writer records its end and clears the hide.' });
}
