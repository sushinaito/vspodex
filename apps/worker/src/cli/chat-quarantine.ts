import {
  assertChatQuarantineStore, CHAT_QUARANTINE_LISTED,
  type ChatQuarantineRecord, type ChatQuarantineReport, type ChatQuarantineStore,
} from '../lib/commands/d1-chat-quarantine';

/**
 * Operator command for one quarantined native chat stream
 * (docs/runbook-d1-chat-quarantine.md):
 *
 *   tsukimi-worker chat-quarantine --stream-id <uuid>                                  # read-only report
 *   tsukimi-worker chat-quarantine --stream-id <uuid> --release --quarantine-id <uuid> # clear one reviewed quarantine
 *
 * Native D1 backend only; PostgreSQL ingestion records no quarantine. A native
 * chat flush whose commit outcome was unknown quarantines its stream: automatic
 * selection skips it and session activation refuses it, so its state is not
 * reset before someone has looked at it. Each such outcome is a separate
 * quarantine with its own ID, and a stream can have several open at once
 * (overlapping sessions in separate processes); it stays blocked until every
 * one is released. The report lists the open quarantines (oldest first, at
 * most CHAT_QUARANTINE_LISTED, with their total), each with its own release
 * command, plus the per-session state row and the stored event count.
 *
 * `--release` must name a quarantine ID the operator reviewed and deletes only
 * that quarantine row (never chat state or events, never another quarantine).
 * An ID already released reports so and writes nothing; an ID that is neither
 * open nor released for the stream is refused while the stream has open
 * quarantines, which are then printed for review. That is what makes the retry
 * after an unknown release outcome safe: rerun the printed command, which
 * names the ID.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const USAGE = 'usage: --stream-id <lower-case uuid> [--release --quarantine-id <lower-case uuid>]';

export function parseChatQuarantineArgs(args: readonly string[]): { streamId: string; release: boolean; quarantineId?: string } {
  let streamId: string | undefined;
  let quarantineId: string | undefined;
  let release = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--stream-id' && streamId === undefined && i + 1 < args.length) streamId = args[++i];
    else if (key === '--quarantine-id' && quarantineId === undefined && i + 1 < args.length) quarantineId = args[++i];
    else if (key === '--release' && !release) release = true;
    else throw new Error('Invalid chat-quarantine argument; ' + USAGE);
  }
  // A release always names the quarantine it reviewed; inspection names none.
  if (!streamId || !UUID.test(streamId) || release !== (quarantineId !== undefined) ||
      (quarantineId !== undefined && !UUID.test(quarantineId))) throw new Error('Invalid chat-quarantine argument; ' + USAGE);
  return release ? { streamId, release, quarantineId } : { streamId, release };
}

export type ChatQuarantineStatus = 'quarantined' | 'not-quarantined' | 'released' | 'already-released' | 'refused';

const inspectCommand = (streamId: string) => `tsukimi-worker chat-quarantine --stream-id ${streamId}`;
const releaseCommand = (streamId: string, quarantineId: string) => `${inspectCommand(streamId)} --release --quarantine-id ${quarantineId}`;

export async function runChatQuarantine({ store, args = process.argv.slice(3), signal }: {
  store?: ChatQuarantineStore;
  args?: string[];
  signal?: AbortSignal;
} = {}) {
  const command = parseChatQuarantineArgs(args);
  assertChatQuarantineStore(store);
  const { streamId, quarantineId } = command;
  const missing = () => new Error(`No stream ${streamId}; nothing was written. Check the stream UUID.`);
  let report = await store.inspect(streamId, signal, quarantineId);
  if (!report) throw missing();
  if (quarantineId === undefined) return print(report.openQuarantines ? 'quarantined' : 'not-quarantined', report);
  if (report.requested) {
    let released: Awaited<ReturnType<ChatQuarantineStore['release']>>;
    try {
      released = await store.release(streamId, quarantineId, signal);
    } catch (cause) {
      // The printed retry names this quarantine, so it can only ever release this one.
      throw new Error(`Chat quarantine release outcome is unknown (${cause instanceof Error ? cause.message : String(cause)}). ` +
        `A retry releases only quarantine ${quarantineId} and never another one; rerun exactly: ${releaseCommand(streamId, quarantineId)}`, { cause });
    }
    // The count of what remains comes from the release batch; the listing would be stale, so it is not printed.
    if (released) return print('released', report, { subject: released, requested: quarantineId, open: released.openQuarantines, listing: false });
    // It changed between the read and the delete: decide again from a fresh read.
    report = await store.inspect(streamId, signal, quarantineId);
    if (!report) throw missing();
    if (report.requested) throw new Error(`Chat quarantine ${quarantineId} was not released; nothing was written. Inspect again.`);
  }
  if (report.released) return print('already-released', report, { subject: report.released, requested: quarantineId });
  if (report.openQuarantines) {
    // Never adopt a quarantine the operator has not reviewed.
    const result = print('refused', report, { requested: quarantineId });
    throw Object.assign(new Error(`Refused: ${quarantineId} is not an open quarantine of stream ${streamId}, nor one released here; ` +
      `the stream has ${report.openQuarantines} open quarantine(s) (reported above). Nothing was written.`), { report: result });
  }
  return print('not-quarantined', report, { requested: quarantineId });
}

function print(status: ChatQuarantineStatus, report: ChatQuarantineReport, options: {
  subject?: ChatQuarantineRecord & { releasedAt?: string };
  requested?: string;
  open?: number;
  listing?: boolean;
} = {}) {
  const { subject, requested, open = report.openQuarantines, listing = true } = options;
  const streamId = report.streamId;
  const quarantines = report.quarantines.map(q => ({ ...q, release: releaseCommand(streamId, q.quarantineId) }));
  // Commands go last and unpunctuated, so each can be copied exactly.
  const page = open > quarantines.length
    ? ` Only the first ${quarantines.length} of ${open} are listed (oldest first, at most ${CHAT_QUARANTINE_LISTED}); release the reviewed ones, then inspect again for the rest.`
    : '';
  const commands = `${page} Release commands, one per quarantine: ${quarantines.map(q => q.release).join(' ; ')}`;
  const stillOpen = `The stream is still quarantined by ${open} open quarantine(s): automatic selection and activation stay blocked until every one is released.`;
  const next = status === 'quarantined'
    ? `Check the state and stored events (docs/runbook-d1-chat-quarantine.md), then release each reviewed quarantine by its own ID.${commands}`
    : status === 'released'
      ? open
        ? `Released ${subject!.quarantineId}. ${stillOpen} Inspect them with: ${inspectCommand(streamId)}`
        : 'Released: the stream has no other open quarantine, so automatic selection may start a new session, which resets the per-session counters.'
      : status === 'already-released'
        ? 'Already released earlier (for example by a release whose outcome was unknown); nothing was written.' +
          (open ? ` ${stillOpen} Review each listed one, then release it by its own ID.${commands}` : '')
        : status === 'refused'
          ? `Refused: ${requested} is not an open quarantine of this stream; nothing was written. ` +
            `Review the open quarantines listed here, then release each by its own ID.${commands}`
          : requested
            ? `Nothing to release: the stream has no open quarantine and ${requested} was never released here; nothing was written.`
            : 'Nothing to release: the stream has no open quarantine.';
  const result = {
    status, streamId,
    ...(requested ? { requestedQuarantineId: requested } : {}),
    ...(subject ? {
      quarantineId: subject.quarantineId, reason: subject.reason, quarantinedAt: subject.quarantinedAt,
      releasedAt: subject.releasedAt ?? null,
    } : {}),
    openQuarantines: open,
    ...(listing ? { quarantines } : {}),
    state: report.state, storedEvents: report.storedEvents, next,
  };
  console.log(JSON.stringify({ chatQuarantine: result }));
  return result;
}
