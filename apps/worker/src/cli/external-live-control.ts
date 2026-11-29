import { assertOperatorRepairStore, type ExternalLiveControlStore } from '../lib/commands/operator-repair-store';
import { createPostgresExternalLiveControlStore } from '../lib/commands/postgres-operator-repairs';
import { emitRepair, refuse, unknownOutcome } from './operator-repair-output';

/**
 * Operator command for the external live control row (docs/runbook-external-live.md):
 *
 *   tsukimi-worker external-live-control                       # show enabled and the Twitch request ledger
 *   tsukimi-worker external-live-control --enable|--disable    # plan
 *   tsukimi-worker external-live-control --enable|--disable --apply
 *
 * PostgreSQL by default; the native D1 store when WORKER_DATABASE_BACKEND=d1.
 * It sets only `external_live_control.enabled`, and only when it differs.
 * Disabling is the runbook's immediate rollback: resolver claims and bridge
 * updates stop, while permanent links stay until EXTERNAL_LIVE_PAGES_ENABLED
 * is removed from web and worker. The first activation's bounded seed of
 * collaborators of live hosts (runbook step 3) is not part of this command.
 */
const USAGE = 'usage: [--enable|--disable [--apply]]';
const INSPECT = 'tsukimi-worker external-live-control';

export function parseExternalLiveControlArgs(args: readonly string[]): { enabled: boolean | null; apply: boolean } {
  let enabled: boolean | null = null, apply = false;
  for (const key of args) {
    if ((key === '--enable' || key === '--disable') && enabled === null) enabled = key === '--enable';
    else if (key === '--apply' && !apply) apply = true;
    else throw new Error('Invalid external-live-control argument; ' + USAGE);
  }
  if (apply && enabled === null) throw new Error('Invalid external-live-control argument; ' + USAGE);
  return { enabled, apply };
}

const effect = (enabled: boolean) => enabled
  ? 'Resolver claims and bridge updates resume. The first activation also needs the runbook\'s bounded seed (step 3) and EXTERNAL_LIVE_PAGES_ENABLED=1 on web and worker; this command does neither.'
  : 'Resolver claims and bridge updates stop now. Permanent links stay until EXTERNAL_LIVE_PAGES_ENABLED is removed from web and worker (runbook "Rollback").';

export async function runExternalLiveControl({ store, args = process.argv.slice(3), signal }: {
  store?: ExternalLiveControlStore;
  args?: string[];
  signal?: AbortSignal;
} = {}) {
  const { enabled, apply } = parseExternalLiveControlArgs(args);
  const repairs = store ?? createPostgresExternalLiveControlStore();
  assertOperatorRepairStore('externalLiveControl', repairs);
  const emit = (result: Record<string, unknown>) => emitRepair('externalLiveControl', { status: result.status, storage: repairs.externalLiveControlStorage, ...result });
  const current = await repairs.inspect(signal);
  if (!current) {
    const refusal = { rule: 'missing-control', reason: 'the external_live_control row is missing (migration 0080 not applied?)' };
    return refuse(emit({ status: 'refused', current: null, refused: refusal, next: 'Nothing was written.' }), 'external-live-control', refusal);
  }
  if (enabled === null) return emit({ status: 'current', current, next: `To change it: ${INSPECT} --enable|--disable, then the same with --apply.` });
  const flag = enabled ? '--enable' : '--disable';
  if (current.enabled === enabled) return emit({ status: 'unchanged', current, planned: { enabled }, next: `Already ${enabled ? 'enabled' : 'disabled'}; nothing was written.` });
  if (!apply) return emit({ status: 'planned', current, planned: { enabled }, apply: `${INSPECT} ${flag} --apply`, next: 'Nothing was written. ' + effect(enabled) });
  let after;
  try {
    after = await repairs.set(enabled, signal);
  } catch (cause) {
    return unknownOutcome(emit({ status: 'unknown', current, planned: { enabled }, next: `Inspect before another command: ${INSPECT}` }), 'external-live-control', INSPECT, cause);
  }
  if (!after) {
    const refusal = { rule: 'changed-since-inspect', reason: `enabled changed to ${enabled} by someone else after this command read it` };
    return refuse(emit({ status: 'refused', current, planned: { enabled }, refused: refusal, next: `Nothing was written. Inspect: ${INSPECT}` }), 'external-live-control', refusal);
  }
  return emit({ status: 'applied', current, planned: { enabled }, after, next: effect(enabled) });
}
