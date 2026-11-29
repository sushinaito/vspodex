import { assertOperatorRepairStore, operatorText, UUID, type CollaboratorDeleteStore } from '../lib/commands/operator-repair-store';
import { createPostgresCollaboratorDeleteStore } from '../lib/commands/postgres-operator-repairs';
import { emitRepair, refuse, shellWord, unknownOutcome } from './operator-repair-output';

/**
 * Deletes one stream_collaborator row, with the stream-deletion approver's
 * guards (its delete.mjs `delete-collaborator`):
 *
 *   tsukimi-worker collaborator-delete --collaborator-id <uuid> --reason "<why>" --evidence "<what was read>"
 *   ... --apply --approved-by "<decider: the observation that met the bar>"
 *
 * PostgreSQL by default; the native D1 store when WORKER_DATABASE_BACKEND=d1.
 * Reason and evidence (at least 12 characters each) are always required and
 * the row is resolved with its stream and channel first; `--apply` also needs
 * `--approved-by`, the audit trail. Rejecting is reversible and almost always
 * better: delete only a row that should never have been extracted, such as a
 * duplicate holding the (stream_id, raw_name) unique index. The delete removes
 * exactly the inspected row, and only while it still names the same stream
 * and raw name. The printed result line is the audit record to keep.
 */
const USAGE = 'usage: --collaborator-id <lower-case uuid> --reason "<text>" --evidence "<text>" [--apply --approved-by "<decider: observation>"]';
const invalid = (detail = '') => new Error('Invalid collaborator-delete argument' + (detail ? ': ' + detail : '') + '; ' + USAGE);

export function parseCollaboratorDeleteArgs(args: readonly string[]): {
  collaboratorId: string; reason: string; evidence: string; approvedBy: string | null; apply: boolean;
} {
  const values: Record<string, string> = {};
  let apply = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (['--collaborator-id', '--reason', '--evidence', '--approved-by'].includes(key) && !(key in values) && i + 1 < args.length) values[key] = args[++i]!;
    else if (key === '--apply' && !apply) apply = true;
    else throw invalid();
  }
  const collaboratorId = values['--collaborator-id'];
  if (!collaboratorId || !UUID.test(collaboratorId) || apply !== ('--approved-by' in values)) throw invalid();
  try {
    return {
      collaboratorId,
      reason: operatorText(values['--reason'], '--reason', 12),
      evidence: operatorText(values['--evidence'], '--evidence', 12),
      approvedBy: apply ? operatorText(values['--approved-by'], '--approved-by', 3) : null,
      apply,
    };
  } catch (error) {
    throw invalid((error as Error).message);
  }
}

const PREFER = 'Rejecting is reversible and is the better call whenever it works; delete only a row that should never have been extracted (e.g. a duplicate holding the stream/name unique index).';

export async function runCollaboratorDelete({ store, args = process.argv.slice(3), signal }: {
  store?: CollaboratorDeleteStore;
  args?: string[];
  signal?: AbortSignal;
} = {}) {
  const { collaboratorId, reason, evidence, approvedBy, apply } = parseCollaboratorDeleteArgs(args);
  const repairs = store ?? createPostgresCollaboratorDeleteStore();
  assertOperatorRepairStore('collaboratorDelete', repairs);
  const emit = (result: Record<string, unknown>) => emitRepair('collaboratorDelete', {
    status: result.status, storage: repairs.collaboratorDeleteStorage, collaboratorId, reason, evidence, approvedBy, ...result });
  const plan = `tsukimi-worker collaborator-delete --collaborator-id ${collaboratorId} --reason ${shellWord(reason)} --evidence ${shellWord(evidence)}`;
  const collaborator = await repairs.inspect(collaboratorId, signal);
  if (!collaborator) {
    const refusal = { rule: 'not-found', reason: `no stream_collaborator ${collaboratorId} on an existing stream and channel` };
    return refuse(emit({ status: 'refused', collaborator: null, refused: refusal, next: 'Nothing was written.' }), 'collaborator-delete', refusal);
  }
  if (!apply) return emit({ status: 'planned', collaborator, prefer: PREFER,
    apply: `${plan} --apply --approved-by "<decider: the observation that met the bar>"`, next: 'Nothing was written.' });
  let deleted;
  try {
    deleted = await repairs.remove({ collaboratorId, streamId: collaborator.streamId, rawName: collaborator.rawName }, signal);
  } catch (cause) {
    return unknownOutcome(emit({ status: 'unknown', collaborator, next: `Inspect before another command: ${plan}` }), 'collaborator-delete', plan, cause);
  }
  if (!deleted) {
    const refusal = { rule: 'changed-since-inspect', reason: 'the row was deleted or changed its stream or name after this command read it' };
    return refuse(emit({ status: 'refused', collaborator, refused: refusal, next: `Nothing was written. Inspect: ${plan}` }), 'collaborator-delete', refusal);
  }
  return emit({ status: 'applied', collaborator, deleted, next: 'Deleted. Keep this line as the audit record (who approved it, on what evidence).' });
}
