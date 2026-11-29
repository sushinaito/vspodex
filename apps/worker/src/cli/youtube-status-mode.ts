import { youtubeAdmissionCalendar } from '@tsukimi/db/d1';
import {
  assertOperatorRepairStore, YOUTUBE_STATUS_MODES,
  type YouTubeStatusControl, type YouTubeStatusModeName, type YouTubeStatusModeStore, type YouTubeStatusModeTransition,
} from '../lib/commands/operator-repair-store';
import { createPostgresYouTubeStatusModeStore } from '../lib/commands/postgres-operator-repairs';
import { emitRepair, refuse, unknownOutcome, type RepairRefusal } from './operator-repair-output';

/**
 * Operator command for the YouTube status control row (docs/runbook-youtube-status.md):
 *
 *   tsukimi-worker youtube-status-mode                                    # show the row
 *   tsukimi-worker youtube-status-mode --generation <G> --mode <legacy|fast|fallback|maintenance>
 *       (--paused|--unpaused) [--drained] [--apply]                       # plan, or apply with --apply
 *
 * PostgreSQL by default (set_youtube_status_mode, migration 0097); the native
 * D1 store when WORKER_DATABASE_BACKEND=d1 (its port of the same barrier).
 * `--generation` is the value just read: it is the compare-and-swap token, so
 * a repeat after an unknown outcome is refused rather than applied twice.
 * `--drained` attests that every producer of the current generation has
 * stopped; the command cannot check that, the operator must.
 *
 * Refused before any write, with the runbook's reason: legacy after strict
 * activation (never roll back to legacy; fallback is the rollback); a stale
 * generation; switching out of an unpaused legacy/fast/fallback generation
 * (pause, drain, then switch); opening a generation without drain attestation;
 * leaving maintenance without a completed reconciliation of the current
 * generation in the last ten minutes; the first strict activation outside the
 * drained 00:02–00:10 Pacific window after a pause at least 35 s before
 * midnight. The database barrier re-checks all of them when applying.
 */
const USAGE = 'usage: [--generation <n> --mode <legacy|fast|fallback|maintenance> (--paused|--unpaused) [--drained] [--apply]]';
const INSPECT = 'tsukimi-worker youtube-status-mode';
const invalid = () => new Error('Invalid youtube-status-mode argument; ' + USAGE);

export function parseYouTubeStatusModeArgs(args: readonly string[]): { transition: YouTubeStatusModeTransition | null; apply: boolean } {
  let generation: string | undefined, mode: string | undefined, paused: boolean | undefined, drained = false, apply = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--generation' && generation === undefined && i + 1 < args.length) generation = args[++i];
    else if (key === '--mode' && mode === undefined && i + 1 < args.length) mode = args[++i];
    else if ((key === '--paused' || key === '--unpaused') && paused === undefined) paused = key === '--paused';
    else if (key === '--drained' && !drained) drained = true;
    else if (key === '--apply' && !apply) apply = true;
    else throw invalid();
  }
  if (generation === undefined && mode === undefined && paused === undefined) {
    if (drained || apply) throw invalid();
    return { transition: null, apply };
  }
  // Canonical decimal only: no sign, no leading zero, within the safe range.
  if (generation === undefined || !/^(0|[1-9]\d{0,15})$/.test(generation) || !Number.isSafeInteger(Number(generation))
    || !(YOUTUBE_STATUS_MODES as readonly string[]).includes(mode ?? '') || paused === undefined) throw invalid();
  return { transition: { generation: Number(generation), mode: mode as YouTubeStatusModeName, paused, drained }, apply };
}

/** Microseconds since the epoch for canonical stamps, so boundaries match SQL exactly. */
const micros = (value: string): bigint => BigInt(Date.parse(value.slice(0, 23) + 'Z')) * 1000n + BigInt(value.slice(23, 26));
const AT_COMMIT = 'at commit';

export interface YouTubeStatusModePlan {
  refused: RepairRefusal | null;
  planned: {
    generation: number; mode: YouTubeStatusModeName; dispatchPaused: boolean;
    enteredAt: string; dispatchPausedAt: string | null; strictSince: string | null;
  };
}

/** The runbook's rules, in the order they are reported. Pure: the caller supplies the database clock. */
export function planYouTubeStatusMode(control: YouTubeStatusControl, databaseNow: string, t: YouTubeStatusModeTransition): YouTubeStatusModePlan {
  const switching = t.mode !== control.mode, emergency = t.mode === 'maintenance' && t.paused;
  const opening = (switching || (control.dispatchPaused && !t.paused)) && !emergency;
  const activating = control.strictSince === null && t.mode !== 'legacy';
  const refused = ((): RepairRefusal | null => {
    if (t.generation !== control.generation) return { rule: 'stale-generation',
      reason: `the current generation is ${control.generation}, not ${t.generation}; the generation is the compare-and-swap token, so read the row again and decide from it` };
    if (control.strictSince !== null && t.mode === 'legacy') return { rule: 'legacy-after-activation',
      reason: `strict accounting has been active since ${control.strictSince}: never return to legacy or an incompatible binary; the rollback is fallback mode (docs/runbook-youtube-status.md, "Fallback and emergency maintenance")` };
    if (switching && control.mode !== 'maintenance' && !control.dispatchPaused && !emergency) return { rule: 'pause-before-switch',
      reason: `dispatch of the current ${control.mode} generation is still open: pause the current mode, abort and drain its producers, then switch with --drained (only paused maintenance may be entered directly)` };
    if (opening && !t.drained) return { rule: 'drain-not-attested',
      reason: 'changing mode or unpausing opens a new generation; verify that every producer of the current one has stopped, then pass --drained' };
    if (control.mode === 'maintenance' && (t.mode === 'fast' || t.mode === 'fallback')) {
      const fresh = control.reconciledGeneration === control.generation && control.reconciledAt !== null
        && micros(control.reconciledAt) >= micros(databaseNow) - 600_000_000n;
      if (!fresh) return { rule: 'reconciliation-required',
        reason: `maintenance can switch to ${t.mode} only after one youtube-status-reconcile completed for generation ${control.generation} within the last ten minutes` };
    }
    if (activating) {
      const lo = youtubeAdmissionCalendar(new Date(Date.parse(databaseNow.slice(0, 23) + 'Z'))).lo, now = micros(databaseNow);
      const pausedEarly = control.dispatchPaused && control.dispatchPausedAt !== null && micros(control.dispatchPausedAt) <= BigInt(lo - 35_000) * 1000n;
      if (!pausedEarly || now < BigInt(lo + 120_000) * 1000n || now > BigInt(lo + 600_000) * 1000n || !t.drained) return { rule: 'activation-window',
        reason: 'the first strict activation needs dispatch paused at least 35 s before Pacific midnight, verified drain, and a time between 00:02 and 00:10 Pacific (docs/runbook-youtube-status.md, "Initial strict cutover")' };
    }
    return null;
  })();
  return {
    refused,
    planned: {
      generation: control.generation + 1, mode: t.mode, dispatchPaused: t.paused,
      enteredAt: switching ? AT_COMMIT : control.enteredAt,
      dispatchPausedAt: !t.paused ? null : control.dispatchPaused ? control.dispatchPausedAt : AT_COMMIT,
      strictSince: control.strictSince ?? (activating ? AT_COMMIT + ' (Pacific day)' : null),
    },
  };
}

const command = (t: YouTubeStatusModeTransition) =>
  `${INSPECT} --generation ${t.generation} --mode ${t.mode} ${t.paused ? '--paused' : '--unpaused'}${t.drained ? ' --drained' : ''}`;

export async function runYouTubeStatusMode({ store, args = process.argv.slice(3), signal }: {
  store?: YouTubeStatusModeStore;
  args?: string[];
  signal?: AbortSignal;
} = {}) {
  const { transition, apply } = parseYouTubeStatusModeArgs(args);
  const repairs = store ?? createPostgresYouTubeStatusModeStore();
  assertOperatorRepairStore('youtubeStatusMode', repairs);
  const emit = (result: Record<string, unknown>) => emitRepair('youtubeStatusMode', { status: result.status, storage: repairs.youtubeStatusModeStorage, ...result });
  const { control, databaseNow } = await repairs.inspect(signal);
  if (!control) {
    const refusal = { rule: 'missing-control', reason: 'the youtube_status_control row is missing (migration 0097 not applied?)' };
    return refuse(emit({ status: 'refused', current: null, databaseNow, refused: refusal, next: 'Nothing was written.' }), 'youtube-status-mode', refusal);
  }
  if (!transition) return emit({ status: 'current', current: control, databaseNow,
    next: `To change it: ${INSPECT} --generation ${control.generation} --mode <mode> --paused|--unpaused [--drained]; add --apply after reviewing the plan.` });
  const { refused, planned } = planYouTubeStatusMode(control, databaseNow, transition);
  const base = { current: control, databaseNow, requested: transition, planned };
  if (refused) return refuse(emit({ status: 'refused', ...base, refused, next: 'Nothing was written.' }), 'youtube-status-mode', refused);
  if (!apply) return emit({ status: 'planned', ...base, apply: command(transition) + ' --apply',
    next: 'Nothing was written. Review the plan, then run the apply command once.' });
  let generation: number;
  try {
    generation = await repairs.apply(transition, signal);
  } catch (cause) {
    return unknownOutcome(emit({ status: 'unknown', ...base,
      next: `Do not repeat it: if it committed, the generation moved and a repeat is refused. Inspect first: ${INSPECT}` }), 'youtube-status-mode', INSPECT, cause);
  }
  if (generation !== transition.generation + 1) {
    return unknownOutcome(emit({ status: 'unknown', ...base, next: `Inspect before another command: ${INSPECT}` }), 'youtube-status-mode', INSPECT,
      new Error(`mode barrier returned generation ${generation}`));
  }
  return emit({ status: 'applied', ...base, generation,
    next: `Applied as generation ${generation}. Confirm with: ${INSPECT}; then follow the runbook's checks for this step.` });
}
