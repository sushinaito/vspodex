#!/usr/bin/env node
/**
 * Operator CLI for the full PostgreSQL -> Cloudflare D1 data copy.
 *
 *   node scripts/d1-migration/copy-run.mjs <command> --work-dir <absolute private directory> [options]
 *
 *   plan       metadata only: schema drift gate, exact export size, page plan, source-egress estimate
 *   export     one READ ONLY, REPEATABLE READ snapshot -> hash-chained pages in the work directory
 *   manifest   build and validate the copy manifest (including the Auth identity manifest)
 *   schema     emit the target schema as ordered SQL files for the operator to apply: schema/ before the import,
 *              schema/post-import/ (runtime triggers an imported row would fire into a copied table) after it
 *   auth-seed  pin the target Auth control row to the snapshot, admit its identities and bar historical orphans
 *   import     apply chunks in dependency order; resumable, receipt first, never an automatic retry
 *   freeze     --emit-sql: write the write-freeze as ordered SQL files for the operator
 *   verify     prove the copy under the freeze, read-only in bounded groups; writes the result and its hash
 *              (a local rehearsal binding freezes and releases by itself). A proof request that gets no
 *              reply is repeated at most twice; what remains is reported as interrupted, never as a difference
 *   release    --emit-sql: write the release as ordered SQL files for the operator
 *   status     summarise the work directory; --check-target confirms freeze/release read-only
 *
 * Connection details come from environment variables only and are never printed:
 *   D1_COPY_SOURCE_URL                                  source PostgreSQL URL
 *   D1_COPY_TARGET_URL / _NAMESPACE / _SECRET           signed remote D1 transport
 * The tool reads no .env file. It prints counts, hashes and catalog names only.
 *
 * It does not drain writers, switch the application backend, apply DDL to a
 * hosted database, or delete anything from the source. It never sends a write a
 * second time without first reading its receipt.
 */
import {randomUUID} from 'node:crypto';
import {readFileSync, realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createContract} from './transfer.mjs';
import {CopyRunError, openWorkDir} from './copy-run-workdir.mjs';
import {SOURCE_ENV, SOURCE_LIMITS, exportSnapshot, openSourceFromEnv, planSource, sourceUsage, validPins} from './copy-run-source.mjs';
import {
  TARGET_ENV, applySchemaToRehearsal, authSeed, buildManifest, emitSchema, importSnapshot, openRehearsalTarget,
  emitFreezeSql, inspectTarget, isImportAttemptStart, latestImportCompletion, openRemoteTargetFromEnv, resolveSnapshot, verifySnapshot,
} from './copy-run-target.mjs';

const COMMANDS = {
  plan: {values: ['work-dir', 'max-source-bytes', 'page-bytes', 'statement-timeout-ms', 'lock-timeout-ms', 'source-id', 'namespace'], flags: ['rehearsal']},
  export: {values: ['work-dir', 'snapshot-id', 'source-id', 'namespace', 'generation', 'previous-generation', 'max-source-bytes', 'statement-timeout-ms', 'lock-timeout-ms'], flags: []},
  manifest: {values: ['work-dir', 'snapshot-id', 'schema-from'], flags: ['allow-incomplete-for-rehearsal']},
  schema: {values: ['work-dir'], flags: ['allow-incomplete-for-rehearsal', 'apply-rehearsal', 'post-import']},
  'auth-seed': {values: ['work-dir', 'snapshot-id'], flags: []},
  import: {values: ['work-dir', 'snapshot-id'], flags: []},
  verify: {values: ['work-dir', 'snapshot-id', 'operation-id'], flags: []},
  freeze: {values: ['work-dir', 'snapshot-id', 'operation-id'], flags: ['emit-sql']},
  release: {values: ['work-dir', 'snapshot-id', 'operation-id'], flags: ['emit-sql']},
  status: {values: ['work-dir'], flags: ['check-target']},
};
const USAGE = 'usage: copy-run.mjs <' + Object.keys(COMMANDS).join('|') + '> --work-dir <absolute private directory> [options]';
const usage = reason => new CopyRunError(reason, {usage: USAGE}, {status: 'usage'});

function parse(argv) {
  const [command, ...rest] = argv, spec = COMMANDS[command];
  if (!spec) throw usage('unknown command');
  const values = {}, flags = {};
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i].startsWith('--') ? rest[i].slice(2) : null;
    if (name !== null && /url|secret|password|token|dsn/i.test(name)) throw usage('connection details are read from environment variables only, never from arguments');
    if (name !== null && spec.flags.includes(name)) { flags[name] = true; continue; }
    if (name === null || !spec.values.includes(name) || i + 1 >= rest.length || Object.hasOwn(values, name)) throw usage('unknown, repeated or incomplete option');
    values[name] = rest[++i];
  }
  if (!values['work-dir']) throw usage('--work-dir is required');
  return {command, values, flags};
}
function number(values, name, {min, max, fallback = null}) {
  if (values[name] === undefined) return fallback;
  const n = /^\d{1,15}$/.test(values[name]) ? Number(values[name]) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw usage(`--${name} must be an integer between ${min} and ${max}`);
  return n;
}

const PLAN_REFUSALS = {
  'catalog-withheld': 'source catalog exceeds the bounded metadata size',
  'catalog-drift': 'source catalog differs from the catalog this tool was built from',
  'auth-users-missing': 'the source has no auth.users table to read confirmed Auth identities from',
  'auth-manifest-bound': 'the source holds more confirmed Auth identities or historical orphan profiles than one seed manifest admits',
  'auth-unconfirmed-profile': 'a profile references an Auth user that exists but is unconfirmed or soft-deleted; the historical-orphan decision covers only Auth users that no longer exist',
  'oversized-row': 'a source row is larger than one page; the transfer foundation cannot split or discard a field',
  'unrepresentable-value': 'a timestamp in the source cannot be carried by the text wire (infinite, or outside years 0001-9999)',
  'copy-manifest-bound': 'the source is larger than the copy manifest admits',
};

const readPlans = workDir => workDir.list('plan').filter(name => /^plan-\d{4}\.json$/.test(name)).map(name => workDir.readJson('plan/' + name));

function statusOf(workDir) {
  const plans = readPlans(workDir), latest = plans.at(-1) ?? null, source = sourceUsage(workDir.scanLedger('source'));
  // One streamed pass over the target ledger; per snapshot and table only counters are kept.
  const writes = {entries: 0, calls: 0, rowsRead: 0, rowsWritten: 0, sizeAfter: null}, progress = new Map();
  for (const entry of workDir.scanLedger('target')) {
    writes.entries++; writes.calls += entry.calls ?? 0; writes.rowsRead += entry.rowsRead ?? 0; writes.rowsWritten += entry.rowsWritten ?? 0; writes.sizeAfter = entry.sizeAfter ?? writes.sizeAfter;
    if (entry.step !== 'import') continue;
    const state = progress.get(entry.snapshotId) ?? {acknowledged: 0, perTable: new Map(), lastChunk: null, attempt: 0};
    progress.set(entry.snapshotId, state);
    // A new target attempt (an empty or replacement database) starts its progress from zero.
    if (isImportAttemptStart(entry)) Object.assign(state, {acknowledged: 0, perTable: new Map(), lastChunk: null, attempt: state.attempt + 1});
    // Each chunk is acknowledged once: by its own applied write, or by the receipt that settled an unknown outcome.
    const counted = (entry.phase === 'chunk' && entry.status === 'applied') || (entry.phase === 'reconcile' && entry.status === 'receipt-committed');
    if (counted) { state.acknowledged++; state.perTable.set(entry.table, (state.perTable.get(entry.table) ?? 0) + 1); }
    if (entry.phase === 'chunk') state.lastChunk = entry.status;
  }
  const snapshots = workDir.list('snapshots').map(snapshotId => {
    const root = 'snapshots/' + snapshotId, complete = workDir.exists(root + '/COMPLETE.json'), failed = workDir.exists(root + '/FAILED.json');
    const seal = complete ? workDir.readJson(root + '/COMPLETE.json') : null, failure = failed ? workDir.readJson(root + '/FAILED.json') : null;
    const directories = workDir.list(root + '/pages');
    const summary = workDir.exists(`manifest/${snapshotId}/summary.json`) ? workDir.readJson(`manifest/${snapshotId}/summary.json`) : null;
    const state = progress.get(snapshotId) ?? {acknowledged: 0, perTable: new Map(), lastChunk: null, attempt: 0};
    const withRows = seal ? seal.tables.filter(table => table.pages > 1) : [];
    // Complete only when the newest completion record belongs to the current target attempt.
    const latest = latestImportCompletion(workDir, snapshotId), imported = latest?.targetAttempt === state.attempt ? latest : null;
    const operations = new Set([...workDir.list('verify'), ...workDir.list('freeze')]);
    const verifications = [...operations].sort().map(operationId => {
      const base = 'verify/' + operationId, started = workDir.exists(base + '/started.json') ? workDir.readJson(base + '/started.json') : null;
      const freeze = workDir.exists(`freeze/${operationId}/index.json`) ? workDir.readJson(`freeze/${operationId}/index.json`) : null;
      if ((started ?? freeze)?.snapshotId !== snapshotId) return null;
      const release = workDir.exists(`release/${operationId}/confirmed.json`) ? 'confirmed-released' : workDir.exists(`release/${operationId}/index.json`) ? 'emitted' : null;
      // A proof says something about the target attempt it ran on; one of an earlier (discarded) target is labelled, not counted.
      // Records written before the attempt was recorded carry none and count as before.
      const attempt = Number.isSafeInteger(started?.targetAttempt) ? started.targetAttempt : null;
      const common = {operationId, freezeBy: freeze ? 'operator' : 'tool', ...(freeze ? {release: release ?? 'not-emitted'} : {}), ...(attempt === null ? {} : {targetAttempt: attempt, ...(attempt === state.attempt ? {} : {earlierTarget: true})})};
      if (workDir.exists(base + '/result.json')) return {...common, state: 'verified', resultHash: workDir.readJson(base + '/result.json').result.hash};
      const failure = workDir.exists(base + '/failed.json') ? workDir.readJson(base + '/failed.json') : null;
      return {...common, state: failure ? (failure.outcome === 'interrupted' ? 'interrupted' : 'not-proven') : started ? 'unfinished' : 'freeze-emitted'};
    }).filter(Boolean);
    const current = verifications.filter(v => !v.earlierTarget);
    return {
      snapshotId, state: complete && !failed ? 'complete' : failed ? 'failed' : 'incomplete',
      export: seal ? {tablesExported: seal.tables.length, pages: seal.totals.pages, rows: seal.totals.rows, payloadBytes: seal.totals.payloadBytes, sourceBytes: seal.totals.sourceBytes, sealHash: seal.hash}
        : {tablesStarted: directories.length, pages: directories.reduce((n, directory) => n + workDir.list(`${root}/pages/${directory}`).length, 0), ...(failure ? {reason: failure.reason} : {})},
      manifest: summary ? {manifestHash: summary.manifestHash, targetSchemaHash: summary.targetSchemaHash, importSchemaHash: summary.importSchemaHash ?? null, chunks: summary.chunks, pages: summary.pages} : null,
      import: {
        state: imported ? 'complete' : workDir.exists(`import/${snapshotId}/started.json`) ? (state.lastChunk === 'unknown' ? 'stopped-unknown-outcome' : 'in-progress') : 'not-started',
        chunksAcknowledged: state.acknowledged, chunks: summary?.chunks ?? null,
        tablesImported: imported ? imported.tables : withRows.filter(table => state.perTable.get(table.key) === table.pages - 1).length, tablesWithRows: withRows.length,
        targetAttempt: state.attempt,
      },
      verification: current.some(v => v.state === 'verified') ? 'verified' : current.some(v => v.state === 'unfinished') ? 'unfinished' : current.some(v => v.state === 'not-proven') ? 'not-proven' : current.some(v => v.state === 'interrupted') ? 'interrupted' : 'not-run',
      verifications,
    };
  });
  return {
    status: 'ok', mode: workDir.identity.mode, catalogHash: workDir.identity.catalogHash,
    plans: plans.length, latestPlan: latest ? {planId: latest.planId, status: latest.status, ...(latest.reason ? {reason: latest.reason} : {}), ...(latest.estimate ? {estimatedExportBytes: latest.estimate.exportBytes, plannedPages: latest.totals.plannedPages, rows: latest.totals.rows} : {})} : null,
    snapshots,
    sourceLedger: {calls: source.calls, totalBytes: source.totalBytes, settledBytes: source.settledBytes, unsettledReservedBytes: source.unsettledReservedBytes, payloadBytes: source.payloadBytes, byPhase: source.byPhase, tables: Object.keys(source.byTable).length},
    targetLedger: writes,
    schema: workDir.exists('schema/index.json') ? (({mode, statements, files, statementsHash, postImport}) => ({mode, statements, files: files.length, statementsHash, postImportFiles: postImport?.files.length ?? null, postImportStatements: postImport?.statements ?? null}))(workDir.readJson('schema/index.json')) : null,
  };
}

/**
 * Run one command. Returns {exitCode, output}; `output` is what `main` prints.
 * `inject` lets a rehearsal supply its own local clients; it cannot relax a production work directory.
 */
export async function run(argv, {env = process.env, inject = {}, signal} = {}) {
  const previousUmask = process.umask(0o077), closers = [];
  let command = null, workDir = null;
  try {
    const parsed = parse(argv), {values, flags} = parsed;
    command = parsed.command;
    const catalog = JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json', import.meta.url), 'utf8')), contract = createContract(catalog);
    const mode = flags.rehearsal ? 'rehearsal' : 'production';
    workDir = openWorkDir(values['work-dir'], {create: command === 'plan', lock: command !== 'status' || Boolean(flags['check-target']), identity: {mode, catalogHash: contract.hash}});
    if (workDir.identity.catalogHash !== contract.hash) throw new CopyRunError('this work directory was created for a different catalog');
    const rehearsal = workDir.identity.mode === 'rehearsal';
    if (command === 'plan' && workDir.identity.mode !== mode) throw new CopyRunError('this work directory was created in the other mode', {mode: workDir.identity.mode});
    const allowIncomplete = Boolean(flags['allow-incomplete-for-rehearsal']);
    if (allowIncomplete && !rehearsal) throw new CopyRunError('--allow-incomplete-for-rehearsal is accepted only when the target is a local rehearsal database');

    const openSource = () => {
      const source = inject.source ?? openSourceFromEnv(env, {rehearsal});
      if (Boolean(source.rehearsal) !== rehearsal) throw new CopyRunError('source does not match the mode of this work directory');
      closers.push(() => source.end?.());
      return source;
    };
    const openTarget = async () => {
      if (inject.target) {
        if (!rehearsal) throw new CopyRunError('a supplied local target is accepted only in a rehearsal work directory');
        return {db: inject.target.db, transport: inject.target.transport === 'remote' ? 'remote' : 'binding', rehearsal: true};
      }
      const target = rehearsal ? await openRehearsalTarget(workDir) : await openRemoteTargetFromEnv(env);
      closers.push(() => target.close());
      return target;
    };
    const timeouts = {
      statementTimeoutMs: number(values, 'statement-timeout-ms', {min: 1000, max: 600000, fallback: 60000}),
      lockTimeoutMs: number(values, 'lock-timeout-ms', {min: 100, max: 60000, fallback: 1000}),
    };
    const maxSourceBytes = number(values, 'max-source-bytes', {min: 1, max: Number.MAX_SAFE_INTEGER});

    const handlers = {
      async plan() {
        const pageBytes = number(values, 'page-bytes', {min: SOURCE_LIMITS.pageBytesMin, max: SOURCE_LIMITS.pageBytesMax, fallback: SOURCE_LIMITS.pageBytesDefault});
        // The source id and namespace are operator pins for the target's Auth control row; no source-side
        // bridge holds them (there is no Auth outbox), so the plan only checks their form early.
        if (values['source-id'] !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(values['source-id'])) throw usage('the source id (--source-id) must be a lowercase UUID');
        if (values.namespace !== undefined && !/^[-A-Za-z0-9_]{1,100}$/.test(values.namespace)) throw usage('--namespace is invalid');
        const {plan, driftDetail, liveCatalog} = await planSource({workDir, source: openSource(), catalog, rehearsal, pageBytes, maxSourceBytes, ...timeouts});
        workDir.writeNew(`plan/${plan.planId}.json`, plan);
        if (driftDetail) workDir.writeNew(`plan/${plan.planId}-drift.json`, {version: 1, planId: plan.planId, differing: driftDetail, liveCatalog});
        const shared = {planId: plan.planId, mode: plan.mode, driftGate: plan.driftGate, catalogHash: plan.catalogHash, liveCatalogHash: plan.liveCatalogHash ?? null, planSourceBytes: plan.source.planBytes, spentSourceBytes: plan.source.spentBytes, maxSourceBytes};
        if (plan.status !== 'planned') {
          throw new CopyRunError(PLAN_REFUSALS[plan.reason] ?? 'plan refused', {...shared, code: plan.reason, ...(plan.drift ? {differingTables: plan.drift.tables, differingFunctions: plan.drift.functions, differingEnums: plan.drift.enums} : {}),
            ...(plan.unrepresentable ? {unrepresentableTables: plan.unrepresentable.map(u => u.table), unrepresentableRows: plan.unrepresentable.reduce((n, u) => n + u.rows, 0)} : {}),
            ...(plan.oversized ? {oversizedTables: plan.oversized.map(o => o.table), largestRowBytes: Math.max(...plan.oversized.map(o => o.maxRowBytes)), pageBytes} : {}), ...(plan.auth ? {identities: plan.auth.identities, events: plan.auth.events, orphanProfiles: plan.auth.orphanProfiles, ...(plan.auth.unconfirmedProfiles ? {unconfirmedProfiles: plan.auth.unconfirmedProfiles} : {})} : {}),
            ...(plan.totals ? {rows: plan.totals.rows, payloadBytes: plan.totals.payloadBytes} : {}), detail: `plan/${plan.planId}.json`});
        }
        return {status: 'planned', ...shared, sourceCatalogDigest: plan.sourceCatalogDigest, tables: plan.totals.tables, rows: plan.totals.rows, payloadBytes: plan.totals.payloadBytes, pageBytes,
          plannedPages: plan.totals.plannedPages, plannedCalls: plan.totals.plannedCalls, estimatedSourceBytes: plan.estimate.exportBytes, reserveBytes: plan.estimate.reserveBytes, requiredBudgetBytes: plan.estimate.requiredBudgetBytes,
          fitsBudget: plan.fitsBudget, identities: plan.auth.identities, events: plan.auth.events, orphanProfiles: plan.auth.orphanProfiles, planHash: plan.hash};
      },
      async export() {
        const plan = readPlans(workDir).at(-1);
        if (!plan) throw new CopyRunError('no plan exists; run plan first');
        if (plan.status !== 'planned') throw new CopyRunError('the latest plan was refused; make a new plan', {planId: plan.planId, code: plan.reason});
        if (maxSourceBytes === null) throw new CopyRunError('an explicit --max-source-bytes budget is required before any row is read');
        const spent = sourceUsage(workDir.scanLedger('source')).totalBytes, required = spent + plan.estimate.exportBytes + plan.estimate.reserveBytes;
        if (required > maxSourceBytes) throw new CopyRunError('the planned export does not fit within the source byte budget', {planId: plan.planId, spentSourceBytes: spent, estimatedSourceBytes: plan.estimate.exportBytes, reserveBytes: plan.estimate.reserveBytes, requiredBudgetBytes: required, maxSourceBytes});
        const pins = {sourceId: values['source-id'], namespace: values.namespace, generation: values.generation ?? randomUUID(), snapshotId: values['snapshot-id'], catalogHash: contract.hash};
        const previousGeneration = values['previous-generation'] ?? null;
        validPins({...pins, previousGeneration});
        if (workDir.exists('snapshots/' + pins.snapshotId)) throw new CopyRunError('this snapshot id was already used; a snapshot is never resumed, choose a new id', {snapshotId: pins.snapshotId});
        const seal = await exportSnapshot({workDir, source: openSource(), catalog, plan, pins, previousGeneration, maxSourceBytes, hooks: inject.hooks, ...timeouts});
        return {status: 'exported', snapshotId: seal.snapshotId, generation: pins.generation, sourceSnapshot: seal.pins.sourceSnapshot, tables: seal.totals.tables, rows: seal.totals.rows, pages: seal.totals.pages, calls: seal.totals.calls,
          payloadBytes: seal.totals.payloadBytes, sourceBytes: seal.totals.sourceBytes, spentSourceBytes: seal.spentSourceBytes, maxSourceBytes, identities: seal.identities, events: seal.events, orphanProfiles: seal.orphanProfiles, authManifestHash: seal.authManifestHash, sealHash: seal.hash, elapsedMs: seal.elapsedMs};
      },
      async manifest() {
        const schemaFrom = values['schema-from'] ?? 'expected';
        if (!['expected', 'target'].includes(schemaFrom)) throw usage('--schema-from must be expected or target');
        const snapshotId = resolveSnapshot(workDir, values['snapshot-id']);
        const summary = await buildManifest(workDir, catalog, {snapshotId, allowIncomplete, schemaFrom, target: schemaFrom === 'target' ? await openTarget() : null});
        return {status: 'manifested', snapshotId, manifestHash: summary.manifestHash, targetSchemaHash: summary.targetSchemaHash, importSchemaHash: summary.importSchemaHash, postImportTriggers: summary.deferredTriggers, authManifestHash: summary.authManifestHash, schemaSource: summary.schemaSource, tables: summary.tables, rows: summary.rows,
          pages: summary.pages, chunks: summary.chunks, sourceBytes: summary.sourceBytes, commandBytes: summary.commandBytes, excludedProfiles: summary.excludedProfiles, tombstonedAuthIds: summary.tombstonedAuthIds, manifestFileBytes: summary.fileBytes, manifestFileSha256: summary.fileSha256};
      },
      async schema() {
        if (flags['apply-rehearsal'] && !rehearsal) throw new CopyRunError('this tool never applies a schema to a hosted database; apply the emitted files yourself');
        if (flags['post-import'] && !flags['apply-rehearsal']) throw usage('--post-import goes with --apply-rehearsal; on a hosted target apply schema/post-import/*.sql yourself after the import');
        const {index, built, existing} = emitSchema(workDir, catalog, {allowIncomplete});
        const postImport = Boolean(flags['post-import']), applied = flags['apply-rehearsal'] ? await applySchemaToRehearsal(workDir, await openTarget(), built, index, {postImport}) : null;
        return {status: existing ? 'already-emitted' : 'emitted', mode: index.mode, runtimeReady: index.runtimeReady, pending: index.pending, statements: index.statements, files: index.files.length, statementsHash: index.statementsHash,
          directory: 'schema', postImportDirectory: index.postImport.directory, postImportFiles: index.postImport.files.length, postImportStatements: index.postImport.statements,
          appliedToRehearsal: Boolean(applied), ...(applied ? {appliedStep: postImport ? 'post-import' : 'import-time', appliedStatements: applied.statements, targetSchemaHash: applied.targetSchemaHash, rowsRead: applied.rowsRead, rowsWritten: applied.rowsWritten, sizeAfter: applied.sizeAfter} : {})};
      },
      async 'auth-seed'() {
        const snapshotId = resolveSnapshot(workDir, values['snapshot-id']);
        return {snapshotId, ...await authSeed(workDir, catalog, {snapshotId, target: await openTarget()})};
      },
      async import() {
        const snapshotId = resolveSnapshot(workDir, values['snapshot-id']);
        const done = await importSnapshot(workDir, catalog, {snapshotId, target: await openTarget(), signal});
        return {status: done.status, snapshotId, manifestHash: done.manifestHash, tables: done.tables, chunks: done.chunks, rows: done.rows, applied: done.applied ?? 0, skipped: done.skipped ?? 0, authEventsDelivered: done.authEventsDelivered,
          phase: done.phase, targetAttempt: done.targetAttempt, ...(done.confirmedBy ? {confirmedBy: done.confirmedBy} : {}), calls: done.target.calls, rowsRead: done.target.rowsRead, rowsWritten: done.target.rowsWritten, sizeAfter: done.target.sizeAfter, ...(done.elapsedMs === undefined ? {} : {elapsedMs: done.elapsedMs})};
      },
      async verify() {
        const snapshotId = resolveSnapshot(workDir, values['snapshot-id']);
        const done = await verifySnapshot(workDir, catalog, {snapshotId, target: await openTarget(), operationId: values['operation-id'], signal});
        const {result} = done, released = done.release?.state === 'released';
        return {status: 'verified', snapshotId, operationId: done.operationId, verification: result.status, resultHash: done.resultHash, recordHash: done.recordHash, resultFileSha256: done.fileSha256, artifact: done.artifact, manifestHash: result.manifestHash,
          applicationTables: result.applicationTables, applicationRows: result.applicationRows, pagesVerified: result.pagesVerified, excludedProfiles: result.excludedProfiles, tombstonedAuthIds: result.tombstonedAuthIds, consistency: result.consistency, statements: result.statements, proofCalls: result.calls, proofRetries: result.readRetries, proofRowsRead: result.rowsRead, proofRowsWritten: result.rowsWritten,
          calls: done.usage.calls, rowsRead: done.usage.rowsRead, rowsWritten: done.usage.rowsWritten, sizeAfter: done.usage.sizeAfter, released, releaseBy: done.release?.by ?? 'tool', ...(released ? {} : {next: 'release --emit-sql --operation-id ' + done.operationId}), activationAuthorized: false};
      },
      async freeze() { return emitted('freeze'); },
      async release() { return emitted('release'); },
      async status() {
        // A confirmed release is recorded first, so the summary below already shows it.
        const target = flags['check-target'] ? await inspectTarget(workDir, catalog, {target: await openTarget()}) : null;
        return {...statusOf(workDir), ...(target ? {target} : {})};
      },
    };
    /** Freeze and release are written as SQL files for the operator; this tool never sends them to a target. */
    async function emitted(kind) {
      if (!flags['emit-sql']) throw usage(`${kind} is written as SQL files for the operator to apply; pass --emit-sql`);
      const snapshotId = resolveSnapshot(workDir, values['snapshot-id']), operationId = values['operation-id'] ?? (kind === 'freeze' ? randomUUID() : undefined);
      if (!operationId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operationId)) throw usage(kind === 'freeze' ? '--operation-id must be a lowercase UUID' : '--operation-id is required and must be a lowercase UUID');
      const done = await emitFreezeSql(workDir, catalog, {snapshotId, operationId, kind});
      return {status: 'emitted', kind, snapshotId, operationId, manifestHash: done.manifestHash, directory: `${kind}/${operationId}`, files: done.files.length, statements: done.files.reduce((n, f) => n + f.statements, 0),
        largestFileBytes: Math.max(...done.files.map(f => f.bytes)), ...(kind === 'freeze' ? {frozenSchemaHash: done.frozenSchemaHash, guards: done.guards} : {baselineSchemaHash: done.baselineSchemaHash}),
        next: kind === 'freeze' ? `apply ${kind}/${operationId}/*.sql in order, then verify --operation-id ${operationId}` : `apply ${kind}/${operationId}/*.sql in order, then status --check-target`};
    }
    return {exitCode: 0, output: {command, ...await handlers[command]()}};
  } catch (error) {
    const safe = error instanceof CopyRunError ? error : new CopyRunError('internal failure; see the private error record', {}, {status: 'failed', cause: error});
    let detail = null;
    if (workDir && command !== 'status' && (safe.cause || safe.privateDetail)) {
      // Raw driver and database messages can quote row values: they go to the private directory, never to the terminal.
      try {
        const chain = [];
        for (let cause = safe.cause; cause && chain.length < 8; cause = cause.cause) chain.push({name: cause.name, message: String(cause.message), code: cause.code ?? null, stack: String(cause.stack ?? '')});
        const name = 'errors/' + new Date().toISOString().replace(/[^0-9]/g, '') + '-' + process.pid + '-' + randomUUID().slice(0, 8) + '.json';
        workDir.writeNew(name, {version: 1, command, status: safe.status, reason: safe.reason, fields: safe.fields, private: safe.privateDetail, causes: chain});
        detail = name;
      } catch { /* the refusal itself is still reported */ }
    }
    return {exitCode: safe.status === 'usage' ? 2 : 1, output: {command, status: safe.status, reason: safe.reason, ...safe.fields, ...(detail ? {errorRecord: detail} : {})}};
  } finally {
    for (const close of closers.reverse()) { try { await close(); } catch { /* closing is best effort */ } }
    workDir?.release();
    process.umask(previousUmask);
  }
}

async function main() {
  // Between chunks only: an interrupted import stops cleanly and resumes by receipt.
  const abort = new AbortController(), argv = process.argv.slice(2);
  if (argv[0] === 'import') for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => abort.abort());
  const {exitCode, output} = await run(argv, {signal: abort.signal});
  (exitCode === 0 ? process.stdout : process.stderr).write(JSON.stringify(output) + '\n');
  process.exitCode = exitCode;
}

const invoked = (() => { try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (invoked) await main();

export {SOURCE_ENV, TARGET_ENV};
