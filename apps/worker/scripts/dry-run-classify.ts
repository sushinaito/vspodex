/**
 * Dry-run the LLM classifier without writing a classification. Two modes:
 *
 *   pnpm --filter worker exec tsx --env-file=.env scripts/dry-run-classify.ts
 *     - Synthetic input (a hardcoded collab-style title). Verifies API key,
 *       network, and schema parsing in one shot. No stream read.
 *
 *   pnpm --filter worker exec tsx --env-file=.env scripts/dry-run-classify.ts --from-db
 *     - Picks the most recent unclassified stream from the PostgreSQL
 *       database and classifies it with the real roster. Confirms end-to-end
 *       behaviour without inserting a classification.
 *
 * Either mode prints the model's structured response so you can sanity-check
 * before flipping STREAM_CLASSIFY_ENABLED=true on Render. The live API calls
 * are paid (Claude) and are admitted through the daemon's daily request
 * ledger, so each attempt counts against the same cap as production and a
 * run with no reachable ledger sends nothing.
 */
import { eq, sql } from 'drizzle-orm';
import { channel, stream, streamClassification } from '@tsukimi/db';
import { db } from '../src/lib/db';
import { classifyStreamWithLLM, type RosterEntry } from '../src/lib/llm-classify-stream';
import {
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_MODEL,
  classifierKeys,
  hasKeyFor,
  primaryKeyName,
} from '../src/lib/classify/models';
import { createClassifierAdmission } from '../src/lib/classify/request-budget';
import { selectWorkerBackend } from '../src/lib/worker-backend';
import { nativeInitMode } from '../src/cli/native-init';

let native: ReturnType<typeof selectWorkerBackend>;

const keys = classifierKeys();
const model = DEFAULT_MODEL;
const fallbackModel = DEFAULT_FALLBACK_MODEL;
if (!hasKeyFor(model, keys)) {
  console.error(`${primaryKeyName(model)} is not set. Add it to apps/worker/.env and re-run.`);
  process.exit(1);
}
const fromDb = process.argv.includes('--from-db');

const SYNTHETIC: Parameters<typeof classifyStreamWithLLM>[0] = {
  title: '【APEX】ランクマでマスター目指す配信！with 渋谷ハル、ありさか、k4sen',
  description: '今日はApex Legendsのランクマッチをやります。コラボメンバー: 渋谷ハル、ありさか、k4sen。よろしくお願いします！',
  gameNameRaw: null,
  scheduledStartAt: null,
  hostChannelId: '00000000-0000-0000-0000-000000000001',
  hostDisplayName: '【テスト】Test Host',
  roster: [
    { channelId: '00000000-0000-0000-0000-000000000002', displayName: '渋谷ハル', aliases: ['Shibuya Hal', 'shibuhal', 'ハル'] },
    { channelId: '00000000-0000-0000-0000-000000000003', displayName: 'ありさか', aliases: ['Arisaka'] },
    { channelId: '00000000-0000-0000-0000-000000000004', displayName: 'k4sen', aliases: ['カセン'] },
    { channelId: '00000000-0000-0000-0000-000000000005', displayName: 'Decoy Member', aliases: [] },
  ],
};

async function main() {
  const input = fromDb ? await pickFromDb() : SYNTHETIC;
  if (!input) {
    console.error('No unclassified stream found in DB. Try without --from-db.');
    process.exit(1);
  }

  console.log('── INPUT ─────────────────────────────────────────────────────────');
  console.log('host:        ', input.hostDisplayName, `(${input.hostChannelId})`);
  console.log('title:       ', input.title);
  console.log('description: ', (input.description ?? '(none)').slice(0, 200));
  console.log('gameNameRaw: ', input.gameNameRaw ?? '(none)');
  console.log('roster size: ', input.roster.length);
  console.log('model:       ', model);
  console.log('fallback:    ', fallbackModel || '(disabled)');
  console.log();

  // Every live attempt, retries and fallback included, reserves one request
  // in the daemon's own daily ledger: native D1 when
  // WORKER_DATABASE_BACKEND=d1, otherwise PostgreSQL, as the classify tick
  // chooses. A native runtime first passes the same startup check as
  // `tsukimi-worker classify-streams` (the D1 import's snapshot and catalog
  // identity); a mismatch throws before any reservation. Admission then fails
  // closed, so a full or unreachable ledger sends no request at all.
  native = selectWorkerBackend();
  if (native) await native.initialize(undefined, nativeInitMode('classify-streams'));
  const ledger = native?.poll.classifier ?? db();
  const t0 = Date.now();
  const outcome = await classifyStreamWithLLM(input, {
    ...keys,
    admitRequest: createClassifierAdmission(ledger, model, fallbackModel || null),
    model,
    fallbackModel: fallbackModel || undefined,
  });
  const latencyMs = Date.now() - t0;

  if (outcome.result === null) {
    console.error(`── FAILED (${latencyMs}ms) ───────────────────────────────────`);
    if (outcome.retryAt) {
      console.error(
        `Deferred until ${new Date(outcome.retryAt).toISOString()}: the daily request ledger refused or could not be ` +
          'reached, or every model is paused (see the classify: log lines above).',
      );
    }
    console.error(
      `classifyStreamWithLLM returned null (blocked=${outcome.blocked}). Common causes:`,
    );
    if (outcome.blocked) {
      console.error('  • The model declined the prompt (Claude stop_reason "refusal" / Gemini blockReason)');
    }
    console.error('  • Bad/expired CLAUDE_API_KEY or GEMINI_API_KEY, or a billing failure (401/402/403)');
    console.error('  • Rate limit (429) — wait a minute and retry');
    console.error('  • Model name typo (404)');
    console.error('  • Network/timeout');
    console.error('Run with NODE_DEBUG=* for verbose fetch logs.');
    return exit(1);
  }

  const result = outcome.result;
  console.log(`── OUTPUT (${latencyMs}ms) ─────────────────────────────────────`);
  console.log(JSON.stringify(result, null, 2));
  console.log();
  console.log('── SANITY ───────────────────────────────────────────────────────');
  console.log('streamType:        ', result.streamType);
  console.log('game:              ', result.game.canonicalName ?? '(none)', `(conf ${result.game.confidence.toFixed(2)})`);
  console.log('overallConfidence: ', result.overallConfidence.toFixed(2));
  console.log('collaborators:');
  for (const c of result.collaborators) {
    const matched = c.suggestedChannelId
      ? input.roster.find((r) => r.channelId === c.suggestedChannelId)?.displayName ?? '(roster id not in our roster!)'
      : '(no match suggested)';
    console.log(`  • "${c.rawName}" -> ${matched} (conf ${c.confidence.toFixed(2)})`);
  }
  console.log();
  console.log('No classification written. Each API attempt reserved one request in the daily ledger.');
  return exit(0);
}

/** Close the native runtime (if one was opened) before leaving. */
async function exit(code: number): Promise<never> {
  await native?.close().catch(() => undefined);
  process.exit(code);
}

async function pickFromDb(): Promise<Parameters<typeof classifyStreamWithLLM>[0] | null> {
  const dbi = db();
  // Pre-migration: stream_classification may not exist yet, so we just pick
  // the most recent stream regardless of classification status. After the
  // migration applies, re-classifying an already-classified row is a no-op
  // because this script doesn't write — and the prod CLI uses a proper
  // LEFT JOIN to skip already-classified rows.
  const tableExists = await classificationTableExists(dbi);

  const baseQuery = dbi
    .select({
      id: stream.id,
      channelId: stream.channelId,
      title: stream.title,
      description: stream.description,
      gameNameRaw: stream.gameNameRaw,
      scheduledStartAt: stream.scheduledStartAt,
      hostName: channel.displayName,
    })
    .from(stream)
    .innerJoin(channel, eq(channel.id, stream.channelId));

  const rows = tableExists
    ? await baseQuery
        .where(
          sql`NOT EXISTS (SELECT 1 FROM stream_classification sc WHERE sc.stream_id = ${stream.id})`,
        )
        .orderBy(sql`${stream.createdAt} DESC`)
        .limit(1)
    : await baseQuery
        .orderBy(sql`${stream.createdAt} DESC`)
        .limit(1);

  const row = rows[0];
  if (!row) return null;

  const rosterRows = await dbi
    .select({
      channelId: channel.id,
      displayName: channel.displayName,
      aliases: channel.aliases,
    })
    .from(channel)
    .where(eq(channel.isActive, true));

  const roster: RosterEntry[] = rosterRows.map((r) => ({
    channelId: r.channelId,
    displayName: r.displayName,
    aliases: r.aliases ?? undefined,
  }));

  return {
    title: row.title,
    description: row.description,
    gameNameRaw: row.gameNameRaw,
    scheduledStartAt: row.scheduledStartAt,
    hostChannelId: row.channelId,
    hostDisplayName: row.hostName,
    roster,
  };
}

async function classificationTableExists(dbi: any): Promise<boolean> {
  const result = (await dbi.execute(sql`
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'stream_classification'
    LIMIT 1
  `)) as Array<unknown>;
  return result.length > 0;
}

main().catch(async (err) => {
  console.error('dry-run-classify crashed:', err);
  await exit(1);
});
