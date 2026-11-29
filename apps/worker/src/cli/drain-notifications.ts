/**
 * One-shot drain of `notification_outbox`.
 *
 * The daemon drains on a 30s timer, so this exists for the operator cases the
 * timer can't serve: flushing by hand after fixing a bad webhook URL, and
 * proving the whole path (query → render → POST → settle) against a real
 * database without waiting for a member to go live.
 *
 * `--dry-run` renders every pending row and prints the exact Discord payload
 * without sending it or touching the rows — use it to eyeball formatting
 * before pointing the webhook at a live server.
 */
import { log } from '../lib/log';
import type { NotificationStore } from '../lib/notification-store';
import {
  buildDiscordPayload,
  drainNotifications,
  selectPendingNotifications,
  webhookUrlFor,
} from '../lib/discord-notify';

export async function runDrainNotifications(
  opts: { signal?: AbortSignal; store?: NotificationStore } = {},
): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const limitArg = process.argv.indexOf('--limit');
  const limit = limitArg > -1 ? parseInt(process.argv[limitArg + 1] ?? '20', 10) : undefined;

  if (dryRun) {
    const rows = await selectPendingNotifications(limit, opts.store, opts.signal);

    const appUrl = process.env.PUBLIC_APP_URL?.trim() || undefined;
    for (const row of rows) {
      log.info('drain-notifications: would send', {
        outboxId: row.id,
        kind: row.kind,
        hidden: row.isHidden,
        webhookConfigured: webhookUrlFor(row.kind) !== null,
        payload: buildDiscordPayload({ ...row }, { appUrl }),
      });
    }
    log.info('drain-notifications: dry run complete', { pending: rows.length });
    return;
  }

  const result = await drainNotifications({ limit, signal: opts.signal, store: opts.store });
  log.info('drain-notifications: done', { ...result });
}
