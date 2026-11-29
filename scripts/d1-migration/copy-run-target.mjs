/**
 * Target side of the full-copy operator tool: schema emission, manifest
 * construction, Auth identity seed, resumable import and frozen verification.
 * Every step streams the exported pages one file at a time; none holds the copy.
 *
 * The D1 client is supplied by the caller: a local Miniflare database for a
 * rehearsal, or the signed private transport. Nothing here creates a hosted
 * resource, applies DDL to a hosted database, or retries an unknown outcome.
 */
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {createContract, receiptSchema, beginImport, applyChunk, completeImport, IMPORT_REFUSALS} from './transfer.mjs';
import {copyCanonical, copyOrphanSummary, createCopyManifest, createTableStream, validateCopyManifest, dependencyOrder, normalizeCopyOrphans, createsProviderInternalObject, isProviderInternalObject} from './copy-manifest.mjs';
import {COPY_VERIFY_LIMITS, isCopyCallError, readTargetSchema, verifyCopy} from './copy-verifier.mjs';
import {copyFreezeSqlFiles, copyReleaseSqlFiles, copySqlFileStatement, freezeCopy, inspectCopyFreeze, parseCopySqlFile, releaseCopyFreeze} from './copy-freeze.mjs';
import {importTriggerPlan} from './copy-import-triggers.mjs';
import {CopyRunError, hashOf, nextNumbered, sha256} from './copy-run-workdir.mjs';
import {pageArtifact} from './copy-run-source.mjs';

export const TARGET_ENV = Object.freeze({url: 'D1_COPY_TARGET_URL', namespace: 'D1_COPY_TARGET_NAMESPACE', secret: 'D1_COPY_TARGET_SECRET'});
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const COPY_PROOF_RETRIES = COPY_VERIFY_LIMITS.readRetries;
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const tools = () => createRequire(createRequire(new URL('../../apps/web/package.json', import.meta.url)).resolve('wrangler/package.json'));
const quote = name => '"' + name.replaceAll('"', '""') + '"';

let runtime;
/**
 * The TypeScript Auth seed and remote client, bundled once per process. The
 * bundle is code only; it is loaded from a private temporary file that is
 * removed immediately, and nothing is written to the repository.
 */
export function loadRuntime() {
  return runtime ??= (async () => {
    const built = await tools()('esbuild').build({
      stdin: {resolveDir: repoRoot, contents: "export {createAuthIdentitySync} from './packages/db/src/d1/auth-identity-sync.ts';export {createRemoteD1} from './packages/db/src/d1/remote.ts';"},
      bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
    });
    const directory = mkdtempSync(join(tmpdir(), 'copy-run-runtime-'));
    try {
      writeFileSync(join(directory, 'runtime.mjs'), built.outputFiles[0].text, {mode: 0o600, flag: 'wx'});
      return await import(pathToFileURL(join(directory, 'runtime.mjs')).href);
    } finally { rmSync(directory, {recursive: true, force: true}); }
  })();
}

async function localD1(persistencePath) {
  const {Miniflare, convertV4MiniflareOptions} = tools()('miniflare');
  const options = convertV4MiniflareOptions({cf: false, workers: [{name: 'copy-run', modules: true, script: 'export default{fetch(){return new Response("offline")}}', compatibilityDate: '2026-09-01', d1Databases: {TARGET: 'copy-run-rehearsal'}}]});
  const miniflare = new Miniflare({...options, telemetry: {enabled: false}, ...(persistencePath ? {resourcePersistencePath: persistencePath} : {})});
  return {db: await miniflare.getD1Database('TARGET'), close: () => miniflare.dispose()};
}

/** The local rehearsal database, persisted inside the private work directory. */
export async function openRehearsalTarget(workDir) {
  workDir.ensureDir('rehearsal-d1');
  const local = await localD1(workDir.full('rehearsal-d1'));
  return {db: local.db, transport: 'binding', rehearsal: true, close: local.close};
}

/** The signed private transport. URL, namespace and secret come from the environment only. */
export async function openRemoteTargetFromEnv(env) {
  for (const variable of Object.values(TARGET_ENV)) {
    if (typeof env[variable] !== 'string' || !env[variable]) throw new CopyRunError('target connection is not configured', {variable});
  }
  const {createRemoteD1} = await loadRuntime();
  let db;
  try { db = createRemoteD1({url: env[TARGET_ENV.url], namespace: env[TARGET_ENV.namespace], secret: env[TARGET_ENV.secret]}); }
  catch { throw new CopyRunError('target connection variables are invalid', {variables: Object.values(TARGET_ENV)}); }
  return {db, transport: 'remote', rehearsal: false, close: async () => {}};
}

/** Wrap a D1 client so every receipt's rows read/written and size_after are accumulated. */
export function meterD1(db) {
  const inner = new WeakMap(), usage = {calls: 0, batches: 0, failed: 0, rowsRead: 0, rowsWritten: 0, sizeAfter: null};
  const note = result => {
    for (const item of Array.isArray(result) ? result : [result]) {
      const meta = item?.meta;
      if (!meta || !Number.isSafeInteger(meta.rows_read) || !Number.isSafeInteger(meta.rows_written)) continue;
      usage.rowsRead += meta.rows_read; usage.rowsWritten += meta.rows_written;
      if (Number.isSafeInteger(meta.size_after)) usage.sizeAfter = meta.size_after;
    }
  };
  const track = async (send, batch = false) => {
    usage.calls++; if (batch) usage.batches++;
    try { const result = await send(); note(result); return result; }
    catch (error) { usage.failed++; throw error; }
  };
  const wrap = statement => {
    const wrapped = {
      bind: (...values) => wrap(statement.bind(...values)),
      all: () => track(() => statement.all()), run: () => track(() => statement.run()),
      first: (...args) => track(() => statement.first(...args)), raw: (...args) => track(() => statement.raw(...args)),
    };
    inner.set(wrapped, statement);
    return wrapped;
  };
  return {
    db: {
      prepare: sql => wrap(db.prepare(sql)),
      batch: statements => track(() => db.batch(statements.map(statement => inner.get(statement) ?? (() => { throw new Error('foreign statement'); })())), true),
    },
    usage: () => ({...usage}),
  };
}
const usageDelta = (before, after) => ({calls: after.calls - before.calls, rowsRead: after.rowsRead - before.rowsRead, rowsWritten: after.rowsWritten - before.rowsWritten, sizeAfter: after.sizeAfter});

/**
 * What `auth-seed` and `import` write on the import-time schema besides rows of copied tables: the import identity,
 * its receipts and its completion record, the song search index maintained in the same batch as each song chunk, and the Auth tables (the seed, the
 * orphan barriers, replayed deletions and their receipts, the identity gate; every write statement of
 * packages/db/src/d1/auth-identity-sync.ts). Followed, like the row INSERTs, when the deferred triggers are computed.
 */
export const IMPORT_SIDE_WRITES = Object.freeze([
  ['_d1_import_state', 'INSERT'], ['_d1_import_chunk', 'INSERT'], ['_d1_import_state', 'UPDATE'],
  ['app_song_search_trigram', 'DELETE'], ['app_song_search_trigram', 'INSERT'], ['app_song_search_document', 'UPDATE'],
  ['app_auth_sync_control', 'INSERT'], ['app_auth_sync_control', 'UPDATE'], ['app_auth_identity', 'INSERT'], ['app_auth_identity_tombstone', 'INSERT'], ['app_auth_delivery_receipt', 'INSERT'],
].map(Object.freeze));
/**
 * The one trigger those writes reach that may write copied tables. It is the mechanism of the write, not a side effect
 * of it; any other trigger an Auth write reaches is refused like one fired by a row INSERT.
 */
export const IMPORT_EXEMPT_TRIGGERS = Object.freeze([Object.freeze({
  trigger: 'app_auth_identity_tombstone__cascade',
  reason: 'An Auth barrier (tombstone) removes that account: this cascade is the deletion itself. auth-seed writes barriers for historical orphans, which have no identity or profile in the copy and are written before any row; import replays retained source deletions, which the export refuses to carry (it requires an empty event list). verify proves the result either way: every barrier present, no row of a barred account.',
})]);

/**
 * The copy tool's and the Auth sync's own objects: the import identity, receipts and freeze history (`_d1_`) and the Auth
 * identity and sync tables (`app_auth_`), with their indexes and triggers. Their definitions carry the protocol's
 * guarantees and are never pinned from a target unless they equal the generated ones.
 */
const isProtocolObject = name => /^(?:_d1_|app_auth_)/i.test(name ?? '');
const isProtocolEntry = entry => isProtocolObject(entry.name) || isProtocolObject(entry.tbl_name);
/** Names of the protocol objects (by name or owning table) that are not exactly alike in two schema lists. */
function protocolDifferences(expected, actual) {
  const key = entry => entry.type + ':' + entry.name, index = list => new Map(list.filter(isProtocolEntry).map(entry => [key(entry), hashOf(entry)]));
  const a = index(expected), b = index(actual);
  return [...new Set([...a.keys(), ...b.keys()])].filter(name => a.get(name) !== b.get(name)).map(name => name.slice(name.indexOf(':') + 1)).sort();
}
const generatedSchemas = new Map();
/** The schema the current tool generates for this catalog, computed once per process (a throwaway local database). */
function generatedSchema(catalog) {
  const built = targetSchemaStatements(catalog, {allowIncomplete: true});
  if (!generatedSchemas.has(built.hash)) generatedSchemas.set(built.hash, expectedTargetSchema(built));
  return generatedSchemas.get(built.hash);
}

/** The deferral analysis for a list of schema statements and the copied tables of the contract. */
function importPlanFor(statements, tables) {
  // A catalog without songs (a reduced test catalog) has no song search index to maintain.
  const sideWrites = IMPORT_SIDE_WRITES.filter(([table]) => !table.startsWith('app_song_search_') || tables.some(item => item.key === 'public.song'));
  return importTriggerPlan(statements, tables.map(table => table.target), {sideWrites, exempt: IMPORT_EXEMPT_TRIGGERS});
}

/**
 * Ordered target DDL: the application schema followed by the import control tables, split in two steps.
 * `importStatements` is what exists while rows are imported; `postImportStatements` are the runtime triggers
 * through which an import INSERT would write a copied table (`deferredTriggers`, see copy-import-triggers.mjs),
 * created only after the import. `statements` and `hash` are the whole schema in its original order.
 */
export function targetSchemaStatements(catalog, {allowIncomplete}) {
  const probe = buildSchema(catalog, {allowIncompleteForLocalTests: true});
  if (!probe.runtimeReady && !allowIncomplete) throw new CopyRunError('target schema is incomplete: buildSchema does not report the runtime ready', {pending: probe.pending.length, runtimeReady: false});
  const built = probe.runtimeReady ? buildSchema(catalog) : probe;
  // Each statement is exactly its own text: no terminator and no surrounding whitespace (the files add the terminator).
  const statements = [...built.statements.map(statement => statement.sql), ...receiptSchema].map(sql => sql.trim().replace(/[;\s]+$/, ''));
  // The provider's own namespace: D1 refuses such a name, and a target schema read leaves it out, so it could never be proven.
  const internal = statements.findIndex(createsProviderInternalObject);
  if (internal >= 0) throw new CopyRunError('target schema names an object in the provider-internal _cf_ namespace', {statement: internal + 1});
  let plan;
  try { plan = importPlanFor(statements, built.tables); }
  catch (error) { throw new CopyRunError('the target schema cannot be split into its import-time and post-import parts', {}, {status: 'failed', cause: error}); }
  return {statements, importStatements: plan.importStatements, postImportStatements: plan.postImportStatements, deferredTriggers: plan.deferred,
    runtimeReady: built.runtimeReady, pending: built.pending.length, controlStatements: receiptSchema.length, catalogHash: built.catalogHash, hash: hashOf(statements)};
}

/**
 * The application objects a target must show after the import-time statements and then the post-import
 * statements, as the operator applies them, read from a throwaway local database. The emitted files store this
 * same text on any provider (see copySqlFileStatement), and the provider's internal tables are not part of it.
 */
export async function expectedTargetSchema(built) {
  const local = await localD1(null);
  try {
    for (const sql of [...built.importStatements, ...built.postImportStatements]) await local.db.prepare(sql).run();
    const schema = await readTargetSchema(local.db);
    return {schema: schema.schema, hash: schema.hash};
  } finally { await local.close(); }
}

/**
 * Version of `schema/index.json`. 5: the receipt schema enforces the binding and the trigger list itself (guard triggers)
 * and records completion, and the post-import gate requires that record; 4: every post-import file opens with a gate
 * statement and the import identity table carries the import-time schema binding; 3: schema/ holds the import-time statements and schema/post-import/ the
 * deferred triggers; 2 held every statement in schema/; 1 also put each ";" on its own line (see copySqlFileStatement).
 */
const SCHEMA_FILE_FORMAT = 5;
/**
 * First statement of every post-import file. It fails (json() of a non-JSON text) unless this target holds a completed
 * import made under the two-step protocol: an import identity for this catalog with an import-schema binding and the
 * completion record that `import` writes once every bound receipt is present (see completeImport), and the Auth gate of
 * that same snapshot open, which `import` does after that. A provider applies a file atomically, so a refused file
 * creates no trigger; the statement is a SELECT and leaves no object behind.
 */
export const postImportGate = catalogHash => `SELECT CASE WHEN EXISTS(SELECT 1 FROM _d1_import_state s JOIN app_auth_sync_control c ON c.id=1 AND c.snapshot_id=s.snapshot_id AND c.catalog_hash=s.catalog_hash WHERE s.id=1 AND s.catalog_hash='${catalogHash}' AND s.import_schema_hash IS NOT NULL AND s.completed_at IS NOT NULL AND c.phase='identity-ready') THEN 1 ELSE json('post-import schema refused: this target holds no completed import') END AS gate`;
const POST_IMPORT = 'schema/post-import';
const OLD_SCHEMA_FILES = 'the schema files in this work directory were written in an older layout (every trigger before the import, or text a hosted database stores differently from the expected schema); move schema/ out of the work directory and emit them again';
// The statements hash does not say how the statements are split; the names of the deferred triggers do.
const OTHER_SPLIT = 'the schema files emitted in this work directory split the schema differently from this version of the tool (other triggers wait for the import); move schema/ out of the work directory and emit them again';
const sameNames = (a, b) => Array.isArray(a) && Array.isArray(b) && copyCanonical([...a].sort()) === copyCanonical([...b].sort());
/** Where to put a manifest that must be rebuilt: anything left under manifest/ is loaded again by later commands. */
const REBUILD_MANIFEST = 'move manifest/<snapshot> out of the work directory and build it again';
/** Split one emitted schema, freeze or release file back into its statements. */
export function parseSchemaFile(text) {
  try { return parseCopySqlFile(text); }
  catch (error) { throw new CopyRunError('schema file does not end with a complete statement', {}, {cause: error}); }
}

/** Write the target schema as ordered SQL files for the operator. Applies nothing. */
export function emitSchema(workDir, catalog, {allowIncomplete}) {
  const built = targetSchemaStatements(catalog, {allowIncomplete});
  if (workDir.exists('schema/index.json')) {
    const index = workDir.readJson('schema/index.json');
    if (index.version !== SCHEMA_FILE_FORMAT) throw new CopyRunError(OLD_SCHEMA_FILES);
    if (index.statementsHash !== built.hash) throw new CopyRunError('a different target schema was already emitted in this work directory');
    if (!sameNames(index.postImport?.triggers, built.deferredTriggers)) throw new CopyRunError(OTHER_SPLIT);
    return {index, built, existing: true};
  }
  // A manifest that pinned the expected schema must have been built from these exact statements, split the same way.
  for (const snapshotId of workDir.list('manifest')) {
    const summary = workDir.exists(`manifest/${snapshotId}/summary.json`) ? workDir.readJson(`manifest/${snapshotId}/summary.json`) : null;
    if (summary?.schemaSource === 'expected' && summary.statementsHash !== built.hash) throw new CopyRunError('a manifest in this work directory pins a different target schema; the schema code changed since it was built', {snapshotId});
    if (summary && Array.isArray(summary.postImportTriggers) && !sameNames(summary.postImportTriggers, built.deferredTriggers)) throw new CopyRunError('a manifest in this work directory was built with a different import-time / post-import split; the tool changed since it was built: ' + REBUILD_MANIFEST, {snapshotId});
  }
  const mode = built.runtimeReady ? 'complete' : 'incomplete-rehearsal';
  /** One ordered set of files under `directory`; `lines(number, count, first, last)` are the header lines after the first. */
  const write = (directory, statements, headline, lines, gate = null) => {
    const groups = [], files = [];
    for (const sql of statements) {
      const last = groups.at(-1), size = Buffer.byteLength(sql);
      if (last && last.statements.length < 64 && last.bytes + size <= 400000) { last.statements.push(sql); last.bytes += size; }
      else groups.push({statements: gate ? [gate, sql] : [sql], bytes: size + (gate ? Buffer.byteLength(gate) : 0)});
    }
    let first = 1;
    for (const [number, group] of groups.entries()) {
      const name = String(number + 1).padStart(4, '0') + '.sql', last = first + group.statements.length - 1;
      const header = [
        `-- copy-run ${headline}, file ${number + 1} of ${groups.length} (statements ${first}-${last} of ${statements.length}).`, ...lines,
        ...(built.runtimeReady ? [] : ['-- copy-run INCOMPLETE REHEARSAL SCHEMA: never apply this to a hosted database.']),
      ].join('\n') + '\n';
      let text;
      try { text = header + group.statements.map(copySqlFileStatement).join(''); }
      catch (error) { throw new CopyRunError('a target schema statement cannot be written to an operator file', {file: name}, {cause: error}); }
      if (copyCanonical(parseCopySqlFile(text)) !== copyCanonical(group.statements)) throw new CopyRunError('a schema file does not read back as its statements', {file: name});
      const written = workDir.writeNew(directory + '/' + name, text);
      files.push({name, statements: group.statements.length, first, last, bytes: written.bytes, sha256: written.sha256});
      first = last + 1;
    }
    return files;
  };
  const deferred = built.postImportStatements.length;
  const files = write('schema', built.importStatements, 'target schema before the import', [
    '-- copy-run Apply the files in order, each exactly once, to an EMPTY target database, BEFORE auth-seed and import.',
    ...(deferred ? [`-- copy-run ${deferred} runtime triggers are not here: they are in post-import/ and are applied only after the import.`] : []),
  ]);
  // Runtime triggers an imported row would fire into a copied table: they must not exist while rows are imported.
  const postImportFiles = write(POST_IMPORT, built.postImportStatements, 'target schema after the import', [
    '-- copy-run Apply these files in order, each exactly once, only AFTER the import has completed, and before the freeze.',
    '-- copy-run The first statement refuses the file on a target without a completed import; import refuses a target that holds these triggers.',
  ], postImportGate(built.catalogHash));
  const core = {version: SCHEMA_FILE_FORMAT, mode, runtimeReady: built.runtimeReady, pending: built.pending, statements: built.statements.length, controlStatements: built.controlStatements, statementsHash: built.hash, files,
    postImport: {directory: POST_IMPORT, statements: deferred, triggers: built.deferredTriggers, gated: true, files: postImportFiles}, createdAt: new Date().toISOString()};
  const index = {...core, hash: hashOf(core)};
  workDir.writeNew('schema/index.json', index);
  return {index, built, existing: false};
}

/**
 * Local rehearsal only. DDL is never sent to a hosted database or through the remote transport.
 * Before the import it applies the import-time statements to the empty rehearsal database; with `postImport`,
 * after a completed import, it applies the deferred triggers, as the operator does from schema/post-import/.
 */
export async function applySchemaToRehearsal(workDir, target, built, index, {postImport = false} = {}) {
  if (!target.rehearsal || target.transport !== 'binding') throw new CopyRunError('the schema is applied by this tool only to a local rehearsal database');
  const applied = 'schema/applied-rehearsal.json', appliedLater = 'schema/applied-rehearsal-post-import.json', metered = meterD1(target.db);
  const existing = await readTargetSchema(metered.db);
  let statements;
  if (postImport) {
    if (workDir.exists(appliedLater)) throw new CopyRunError('the post-import schema was already applied to the rehearsal database');
    if (!workDir.exists(applied)) throw new CopyRunError('the import-time schema was not applied to the rehearsal database; run schema --apply-rehearsal first');
    if (!workDir.list('import').some(snapshotId => importProgress(workDir, snapshotId).complete)) throw new CopyRunError('no import is complete in this work directory; the post-import triggers are applied after the import');
    if (existing.hash !== workDir.readJson(applied).targetSchemaHash) throw new CopyRunError('the rehearsal database does not show the import-time schema');
    // The same gate the emitted post-import files open with: the target itself must show the completed import.
    try { await metered.db.prepare(postImportGate(built.catalogHash)).run(); }
    catch (error) { throw new CopyRunError('the rehearsal database does not hold a completed import; the post-import triggers are applied after the import', {}, {cause: error}); }
    statements = built.postImportStatements;
  } else {
    if (workDir.exists(applied)) throw new CopyRunError('the schema was already applied to the rehearsal database');
    // A schema read holds application objects only, so an empty database reads as no objects.
    if (existing.schema.length) throw new CopyRunError('the rehearsal database is not empty');
    statements = built.importStatements;
  }
  for (const sql of statements) await metered.db.prepare(sql).run();
  const schema = await readTargetSchema(metered.db), usage = metered.usage();
  workDir.appendLedger('target', {step: postImport ? 'schema-apply-rehearsal-post-import' : 'schema-apply-rehearsal', statements: statements.length, ...usage});
  workDir.writeNew(postImport ? appliedLater : applied, {version: 2, statementsHash: index.statementsHash, targetSchemaHash: schema.hash, appliedAt: new Date().toISOString()});
  return {targetSchemaHash: schema.hash, statements: statements.length, ...usage};
}

/** The messages of an error and its causes, for recognising the target's own refusal text. */
const causeText = error => { const parts = []; for (let cause = error; cause && parts.length < 8; cause = cause.cause) parts.push(String(cause.message ?? cause)); return parts.join(' | '); };

/** Pick the snapshot a later step works on; ambiguity is a refusal, not a guess. */
export function resolveSnapshot(workDir, requested) {
  const complete = workDir.list('snapshots').filter(id => workDir.exists(`snapshots/${id}/COMPLETE.json`) && !workDir.exists(`snapshots/${id}/FAILED.json`));
  if (requested) {
    if (!complete.includes(requested)) throw new CopyRunError('snapshot is not a completed export', {snapshotId: requested});
    return requested;
  }
  if (complete.length !== 1) throw new CopyRunError(complete.length ? 'several completed snapshots exist; name one with --snapshot-id' : 'no completed snapshot exists', {completedSnapshots: complete.length});
  return complete[0];
}

/** The export seal, Auth manifest and private historical-orphan list, proven, plus the page directory layout. Holds no page. */
export function readExportSeal(workDir, catalog, snapshotId) {
  const root = 'snapshots/' + snapshotId, seal = workDir.readJson(root + '/COMPLETE.json');
  const {hash: sealHash, ...sealCore} = seal;
  if (seal.version !== 1 || seal.snapshotId !== snapshotId || sealHash !== hashOf(sealCore)) throw new CopyRunError('export seal integrity mismatch', {snapshotId});
  const authManifest = workDir.readJson(root + '/auth-manifest.json', 1024 * 1024);
  if (hashOf(authManifest) !== seal.authManifestHash) throw new CopyRunError('Auth identity manifest file integrity mismatch', {snapshotId});
  // An export from before the historical-orphan decision has no such artifact and is refused: export again.
  if (typeof seal.authOrphansHash !== 'string' || !workDir.exists(root + '/auth-orphans.json')) throw new CopyRunError('export has no historical-orphan record; export a new snapshot', {snapshotId});
  const orphanDocument = workDir.readJson(root + '/auth-orphans.json', 1024 * 1024);
  let orphans, summary;
  try { orphans = normalizeCopyOrphans(orphanDocument.orphans, authManifest.identities); summary = copyOrphanSummary(orphans, authManifest.identities); }
  catch (error) { throw new CopyRunError('historical-orphan record is invalid', {snapshotId}, {cause: error}); }
  if (orphanDocument.version !== 1 || orphanDocument.snapshotId !== snapshotId || summary.setHash !== seal.authOrphansHash || summary.excludedProfiles !== seal.orphanProfiles) throw new CopyRunError('historical-orphan record integrity mismatch', {snapshotId});
  const order = dependencyOrder(catalog).tables;
  if (seal.tables.length !== order.length || seal.tables.some((table, index) => table.key !== order[index])) throw new CopyRunError('export does not cover every application table in dependency order', {snapshotId});
  const directories = workDir.list(root + '/pages');
  if (directories.length !== seal.tables.length || seal.tables.some(table => !directories.includes(table.directory))) throw new CopyRunError('export page directories do not match the seal', {snapshotId});
  return {seal, authManifest, orphans, orphanSummary: summary};
}

/**
 * One exported page at a time: the file's own hash, its snapshot identity, its
 * place in the page chain and the exact set of file names are all proven.
 * Pages of two snapshots are never mixed; an extra, missing or reordered file fails.
 */
export function* exportedPages(workDir, seal, table) {
  const directory = `snapshots/${seal.snapshotId}/pages/${table.directory}`, names = workDir.list(directory);
  if (names.length !== table.pages || names.some((name, index) => name !== String(index).padStart(6, '0') + '.json')) throw new CopyRunError('export page files do not match the seal', {table: table.key});
  let previous = null, rows = 0, bytes = 0;
  for (let index = 0; index < table.pages; index++) {
    const {hash, ...core} = workDir.readJson(pageArtifact(seal.snapshotId, table.directory, index), 16 * 1024 * 1024);
    if (hash !== hashOf(core) || core.version !== 1 || core.snapshotId !== seal.snapshotId || core.catalogHash !== seal.pins.catalogHash || core.sourceSnapshot !== seal.pins.sourceSnapshot || core.table !== table.key || core.index !== index || core.previousPageHash !== previous) {
      throw new CopyRunError('exported page integrity or hash chain mismatch', {table: table.key, page: index});
    }
    previous = hash; rows += core.result.rows; bytes += core.result.bytes;
    yield {page: {after: core.after, limit: core.limit, maxBytes: core.maxBytes, result: core.result}, chunkHash: core.chunkHash};
  }
  if (previous !== table.headHash || rows !== table.rows || bytes !== table.payloadBytes) throw new CopyRunError('exported page chain does not end at the sealed head', {table: table.key});
}

const referenceFile = (snapshotId, table) => `manifest/${snapshotId}/references/${table.directory}.jsonl`;
/**
 * Stream the pages into a manifest that holds no rows. The page references are
 * written one line at a time to per-table index files whose sha256 is the
 * table's referencesHash; the manifest document holds the table summaries.
 */
export async function buildManifest(workDir, catalog, {snapshotId, allowIncomplete, schemaFrom, target}) {
  const root = 'manifest/' + snapshotId;
  if (workDir.exists(root)) throw new CopyRunError('a manifest already exists for this snapshot; nothing is overwritten', {snapshotId});
  const {seal, authManifest, orphanSummary} = readExportSeal(workDir, catalog, snapshotId), built = targetSchemaStatements(catalog, {allowIncomplete});
  const emitted = workDir.exists('schema/index.json') ? workDir.readJson('schema/index.json') : null;
  if (emitted && emitted.statementsHash !== built.hash) throw new CopyRunError('the schema emitted in this work directory differs from the current target schema; the schema code changed since it was emitted');
  // The expected schema is what the current file format stores; older files are only ever pinned from a target they were applied to.
  if (emitted && emitted.version !== SCHEMA_FILE_FORMAT && schemaFrom !== 'target') throw new CopyRunError(OLD_SCHEMA_FILES + ', or pin a target they were already applied to with --schema-from target');
  if (emitted && emitted.version === SCHEMA_FILE_FORMAT && !sameNames(emitted.postImport?.triggers, built.deferredTriggers)) throw new CopyRunError(OTHER_SPLIT);
  // The manifest pins the final schema and names the triggers that are absent while rows are imported.
  let targetSchema = await expectedTargetSchema(built);
  if (schemaFrom === 'target') {
    const metered = meterD1(target.db), read = await readTargetSchema(metered.db);
    workDir.appendLedger('target', {step: 'manifest-schema-read', snapshotId, ...metered.usage()});
    // The target is pinned as it is. Before the import it lacks the deferred triggers, which are then pinned as the files
    // will create them; after the import it holds them all. Anything in between is a partly applied post-import step.
    const deferred = new Set(built.deferredTriggers), present = read.schema.filter(entry => entry.type === 'trigger' && deferred.has(entry.name)).length;
    if (present !== 0 && present !== deferred.size) throw new CopyRunError('the target holds some but not all post-import triggers; drop the ones that exist (their names are postImport.triggers in schema/index.json), then, if the import is complete, apply schema/post-import/*.sql again', {present, expected: deferred.size});
    // Tables, indexes and views are pinned as the target shows them. Triggers are not: only the generated triggers were
    // analysed for what an imported row can fire, so the target's must be exactly those (their text is stored as written
    // in every file format). A hand-made or altered trigger would run for every imported row.
    const triggers = list => new Map(list.filter(entry => entry.type === 'trigger' && (present || !deferred.has(entry.name))).map(entry => [entry.name, hashOf(entry)]));
    const generated = triggers(targetSchema.schema), shown = triggers(read.schema);
    const differing = [...new Set([...generated.keys(), ...shown.keys()])].filter(name => generated.get(name) !== shown.get(name)).sort();
    if (differing.length) throw new CopyRunError("the target's triggers differ from the generated schema's; a trigger this tool has not analysed could write copied tables during the import. Make the triggers equal to the emitted ones before pinning the target", {differingTriggers: differing.length}, {privateDetail: {differing}});
    // The tool's own protocol objects carry its guarantees (the import identity and receipt tables with their guards, the
    // freeze history, the Auth sync tables). Each must be exactly the generated one, whatever the trigger analysis says:
    // a DEFAULT or CHECK of the target's could, for example, mark an identity complete before any chunk is imported.
    // The same comparison every command runs when it loads a manifest (loadManifest).
    const changed = protocolDifferences(targetSchema.schema.filter(entry => present || !(entry.type === 'trigger' && deferred.has(entry.name))), read.schema);
    if (changed.length) throw new CopyRunError("the target's definition of a protocol object differs from the generated one; this tool's guarantees rest on these objects, so they cannot be pinned as the target shows them. Make them equal to the emitted ones (in practice: an empty database and schema/*.sql)", {protocolObjects: changed});
    const pinned = present ? read.schema : [...read.schema, ...targetSchema.schema.filter(entry => entry.type === 'trigger' && deferred.has(entry.name))];
    // The split must hold for the schema that is pinned, not only for the generated one: a foreign-key action or a
    // conflict clause that only the target has changes what an import can write without changing any trigger. The
    // analysis runs on the target's own definitions and must give exactly the generated deferred set.
    const order = {table: 0, view: 1, index: 2, trigger: 3};
    const definitions = pinned.filter(entry => typeof entry.sql === 'string').sort((a, b) => order[a.type] - order[b.type]).map(entry => entry.sql.trim().replace(/[;\s]+$/, ''));
    let analysed;
    try { analysed = importPlanFor(definitions, createContract(catalog).tables); }
    catch (error) { throw new CopyRunError("the target's own definitions change what an import can write, or cannot be analysed (for example a table-level ON CONFLICT REPLACE); they cannot be pinned. Make the target's tables equal to the emitted ones", {generatedDeferred: deferred.size}, {cause: error}); }
    if (!sameNames(analysed.deferred, built.deferredTriggers)) throw new CopyRunError("the target's own definitions change what an import can write: analysed as the target defines them (for example a foreign-key action the generated schema does not have), other triggers would have to wait for the import. They cannot be pinned; make the target's tables equal to the emitted ones", {generatedDeferred: deferred.size, analysedDeferred: analysed.deferred.length}, {privateDetail: {analysedDeferred: analysed.deferred}});
    targetSchema = {schema: pinned};
  }
  // Built beside the final location and moved into place only when complete.
  const building = `manifest-building/${snapshotId}-${Date.now().toString(36)}-${process.pid}`, writers = new Map();
  let expectedChunk = null, manifest;
  try {
    const tables = seal.tables.map(table => ({key: table.key, maxChunkBytes: seal.maxChunkBytes, pages: (function* () {
      for (const item of exportedPages(workDir, seal, table)) { expectedChunk = item.chunkHash; yield item.page; }
    })()}));
    const onReference = reference => {
      // The chunk chain computed now must be the one computed when each page arrived.
      if (reference.chunkHash !== expectedChunk) throw new CopyRunError('manifest chunk chain differs from the export', {table: reference.table});
      if (!writers.has(reference.table)) writers.set(reference.table, workDir.createAppend(`${building}/references/${seal.tables.find(t => t.key === reference.table).directory}.jsonl`));
      writers.get(reference.table).write(copyCanonical(reference) + '\n');
    };
    try { manifest = await createCopyManifest(catalog, {pins: seal.pins, authManifest, targetSchema: targetSchema.schema, deferredTriggers: built.deferredTriggers, tables, onReference, orphans: orphanSummary}); }
    catch (error) { if (error instanceof CopyRunError) throw error; throw new CopyRunError('exported pages do not form a valid copy manifest', {snapshotId}, {status: 'failed', cause: error}); }
    for (const summary of manifest.tables) {
      const closed = writers.get(summary.key).close();
      if (closed.sha256 !== summary.referencesHash) throw new CopyRunError('page index file does not match its table summary', {table: summary.key}, {status: 'failed'});
    }
  } finally { for (const writer of writers.values()) writer.abort(); }
  const written = workDir.writeNew(building + '/manifest.json', JSON.stringify(manifest));
  const summary = {version: 3, snapshotId, manifestHash: manifest.hash, targetSchemaHash: manifest.targetSchemaHash, importSchemaHash: manifest.importSchemaHash, deferredTriggers: manifest.deferredTriggers.length, postImportTriggers: manifest.deferredTriggers, authManifestHash: manifest.authManifestHash, schemaSource: schemaFrom, statementsHash: built.hash, runtimeReady: built.runtimeReady, tables: manifest.tables.length, rows: manifest.rowCount, pages: manifest.pageCount, chunks: manifest.chunkCount, sourceBytes: manifest.sourceBytes, commandBytes: manifest.commandBytes, excludedProfiles: manifest.orphans.excludedProfiles, tombstonedAuthIds: manifest.orphans.tombstonedAuthIds, fileBytes: written.bytes, fileSha256: written.sha256, createdAt: new Date().toISOString()};
  workDir.writeNew(building + '/summary.json', summary);
  workDir.renameNew(building, root);
  return summary;
}

/**
 * Load and prove the manifest document. Page content is proven while it streams. Every command that uses a manifest
 * loads it here, before it touches the target: besides the document's own hashes, its pinned protocol objects (see
 * isProtocolObject) must be exactly the ones the current tool generates, whatever built the document.
 */
export async function loadManifest(workDir, catalog, snapshotId) {
  const root = 'manifest/' + snapshotId;
  if (!workDir.exists(root + '/summary.json')) throw new CopyRunError('no manifest exists for this snapshot; run manifest first', {snapshotId});
  const summary = workDir.readJson(root + '/summary.json'), body = workDir.readBytes(root + '/manifest.json', 16 * 1024 * 1024);
  if (sha256(body) !== summary.fileSha256) throw new CopyRunError('manifest file integrity mismatch', {snapshotId});
  let manifest, parsed;
  try { parsed = JSON.parse(body.toString('utf8')); }
  catch (error) { throw new CopyRunError('manifest integrity mismatch', {snapshotId}, {cause: error}); }
  // Until 2026-10-02 the provider's internal tables were pinned with the schema; no target schema read can equal that any more.
  if (Array.isArray(parsed?.targetSchema) && parsed.targetSchema.some(entry => typeof entry?.name === 'string' && typeof entry?.tbl_name === 'string' && isProviderInternalObject(entry))) {
    throw new CopyRunError('this manifest was built by an older version of this tool and pins a provider-internal table; ' + REBUILD_MANIFEST, {snapshotId});
  }
  // A version 3 manifest does not say which triggers must be absent while rows are imported; a version 4 one pins a
  // target schema whose receipts are not guarded by the database. Neither target can be continued by this version.
  if (parsed?.version === 3 || parsed?.version === 4) throw new CopyRunError('this manifest was built by an older version of this tool (' + (parsed.version === 3 ? 'it does not pin the import-time schema' : 'its target schema does not guard receipts in the database') + '); move manifest/<snapshot> and schema/ out of the work directory, emit them again and import into an empty database. An import made with that version is not provable unless it was already proven', {snapshotId});
  // A version 5 manifest may have been pinned from a target whose protocol objects differ (the target mode of that version
  // did not compare them), and such a target may already hold an identity marked complete before any chunk.
  if (parsed?.version === 5) throw new CopyRunError('this manifest was built by an older version of this tool (version 5), whose target mode did not compare the protocol objects: rebuild the manifest and start the target again (move manifest/<snapshot> and schema/ out of the work directory, emit both again, apply schema/*.sql to an empty database)', {snapshotId});
  try { manifest = validateCopyManifest(catalog, parsed); }
  catch (error) { throw new CopyRunError('manifest integrity mismatch', {snapshotId}, {cause: error}); }
  if (manifest.hash !== summary.manifestHash || manifest.pins.snapshotId !== snapshotId) throw new CopyRunError('manifest integrity mismatch', {snapshotId});
  const differing = protocolDifferences((await generatedSchema(catalog)).schema, manifest.targetSchema);
  if (differing.length) throw new CopyRunError("this manifest's pinned protocol objects differ from the generated ones (the tool changed since it was built, or the document was edited); this tool's guarantees rest on them: rebuild the manifest and start the target again", {snapshotId, protocolObjects: differing});
  const {orphans, orphanSummary} = readExportSeal(workDir, catalog, snapshotId);
  if (copyCanonical(orphanSummary) !== copyCanonical(manifest.orphans)) throw new CopyRunError('historical-orphan record does not match the manifest', {snapshotId});
  return {manifest, summary, orphans};
}

/**
 * Page source for import and verification: each exported page with its
 * manifest reference, one at a time. A reference file with extra or missing
 * lines, or pages that differ from their references, fails.
 */
export function pageSource(workDir, catalog, snapshotId) {
  const {seal} = readExportSeal(workDir, catalog, snapshotId), byKey = new Map(seal.tables.map(table => [table.key, table]));
  return async function* (key) {
    const table = byKey.get(key);
    if (!table) throw new CopyRunError('unknown table in the page source', {table: key});
    const references = workDir.lines(referenceFile(snapshotId, table));
    for (const item of exportedPages(workDir, seal, table)) {
      const next = references.next();
      let reference = {missing: true};
      if (!next.done) { try { reference = JSON.parse(next.value); } catch { throw new CopyRunError('page index line is damaged', {table: key}); } }
      yield {page: item.page, reference};
    }
    if (!references.next().done) throw new CopyRunError('page index lists more pages than were exported', {table: key});
  };
}
/** The chunk hash the manifest pins for one chunk, read from its table's page index. */
function referencedChunk(workDir, snapshotId, seal, key, sequence) {
  const table = seal.tables.find(t => t.key === key);
  if (!table) return null;
  for (const line of workDir.lines(referenceFile(snapshotId, table))) { const reference = JSON.parse(line); if (reference.sequence === sequence) return reference.chunkHash; }
  return null;
}

/** The target's import identity, or null. An identity written by an older version of the tool has no import_schema_hash column. */
async function targetSnapshot(db) {
  const result = await db.prepare('SELECT * FROM _d1_import_state WHERE id=1').all();
  if (result?.success !== true || !Array.isArray(result.results) || result.results.length > 1) throw new CopyRunError('invalid target import identity receipt', {}, {status: 'failed'});
  return result.results[0] ?? null;
}
function assertSameSnapshot(state, pins) {
  if (state && (state.snapshot_id !== pins.snapshotId || state.catalog_hash !== pins.catalogHash)) {
    throw new CopyRunError('target already contains a different snapshot; a copy needs an empty target database', {targetSnapshotId: String(state.snapshot_id).slice(0, 100), snapshotId: pins.snapshotId});
  }
}
/**
 * An import is adopted only when the target says it began under this manifest's import-time schema (see importGuard in
 * transfer.mjs). This is the tool's admission check; what is enforced for every write is in the database: the receipt
 * schema's guard triggers refuse a receipt without the identity's binding or while a listed trigger exists, and
 * completion and confirmation require every receipt to carry the binding. Receipts of an import without that binding
 * (an older version of the tool, every trigger present), or with another one, are never accepted: a rebuilt manifest
 * does not create the binding.
 */
function assertImportBinding(state, manifest) {
  if (state && state.import_schema_hash !== manifest.importSchemaHash) {
    throw new CopyRunError("the import on this target is not bound to this manifest's import-time schema: it was made by an older version of this tool or under another schema, and its rows may have been written with the post-import triggers present. It cannot be adopted or proven; start again with an empty database", {snapshotId: manifest.pins.snapshotId, bound: typeof state.import_schema_hash === 'string'});
  }
}
const importGuardOf = manifest => ({importSchemaHash: manifest.importSchemaHash, absentTriggers: manifest.deferredTriggers});
// Names are compared as SQLite compares identifiers: without case.
const POST_IMPORT_TRIGGERS_SQL = "SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND name COLLATE NOCASE IN(SELECT value FROM json_each(?))";

/**
 * Read-only admission of a target for `auth-seed` and `import`. Rows are written only to a target that shows exactly
 * the import-time schema (the manifest's schema without its deferred triggers) and holds no other snapshot. A target
 * that already holds the post-import triggers (every file applied up front) is refused before any write: an imported
 * row would fire them. Returns the target's import identity, or null.
 */
async function assertImportTarget(db, manifest) {
  let actual;
  try { actual = await readTargetSchema(db); }
  catch (error) { throw new CopyRunError('target schema could not be read', {}, {status: 'failed', cause: error}); }
  const final = actual.hash === manifest.targetSchemaHash;
  if (actual.hash !== manifest.importSchemaHash && !final) {
    const deferred = new Set(manifest.deferredTriggers), key = entry => entry.type + ':' + entry.name;
    const expected = new Map(manifest.targetSchema.filter(entry => !(entry.type === 'trigger' && deferred.has(entry.name))).map(entry => [key(entry), hashOf(entry)]));
    const seen = new Map(actual.schema.map(entry => [key(entry), hashOf(entry)]));
    const differing = [...new Set([...expected.keys(), ...seen.keys()])].filter(name => expected.get(name) !== seen.get(name));
    // The only difference is some of the post-import triggers: say so, by count.
    const waiting = new Set([...deferred].map(name => name.toLowerCase()));
    const installed = differing.filter(name => name.startsWith('trigger:') && waiting.has(name.slice(8).toLowerCase()) && seen.has(name));
    if (installed.length && installed.length === differing.length) throw new CopyRunError(`${installed.length} of ${deferred.size} post-import triggers are installed on the target; rows are imported before them. Drop them (their names are postImport.triggers in schema/index.json), then run the command again`, {postImportTriggers: installed.length});
    throw new CopyRunError('target schema does not match the manifest', {expectedObjects: expected.size, targetObjects: seen.size, differingObjects: differing.length, expectedSchemaHash: manifest.importSchemaHash, targetSchemaHash: actual.hash}, {privateDetail: {differing: differing.sort()}});
  }
  const state = await targetSnapshot(db);
  assertSameSnapshot(state, manifest.pins);
  assertImportBinding(state, manifest);
  if (actual.hash !== manifest.importSchemaHash) throw new CopyRunError('the post-import triggers are already installed on the target; rows are imported before them. Start again with an empty database and apply only schema/*.sql, or drop exactly the triggers named in schema/post-import', {postImportTriggers: manifest.deferredTriggers.length});
  return state;
}
const authOptions = pins => ({sourceId: pins.sourceId, namespace: pins.namespace, generation: pins.generation, snapshotId: pins.snapshotId, catalogHash: pins.catalogHash});

/**
 * Pin the target Auth control row to this snapshot, admit its confirmed identities
 * and bar every historical orphan's Auth UUID with a terminal barrier, so a
 * delayed callback can never recreate an account the copy left out.
 */
export async function authSeed(workDir, catalog, {snapshotId, target}) {
  const {manifest, orphans} = await loadManifest(workDir, catalog, snapshotId), metered = meterD1(target.db), {createAuthIdentitySync} = await loadRuntime();
  await assertImportTarget(metered.db, manifest);
  const auth = createAuthIdentitySync(metered.db, authOptions(manifest.pins));
  let state, status = 'already-seeded';
  try {
    state = await auth.inspectSeed(manifest.authManifest);
    if (!state) {
      // Not present under this generation: one write. A lost reply is reconciled by the inspect above on the next run.
      status = 'seeded';
      await auth.seed(manifest.authManifest);
      state = await auth.inspectSeed(manifest.authManifest);
    }
    // Idempotent while the seed is closed (an existing barrier is kept); a later phase only proves them.
    if (state?.phase === 'closed') await auth.barrierOrphans(manifest.authManifest, orphans);
    else if (state && await auth.inspectOrphans(orphans) !== orphans.length) throw new Error('historical orphan barriers missing after the identity gate opened');
  } catch (error) {
    workDir.appendLedger('target', {step: 'auth-seed', snapshotId, status: 'unknown', ...metered.usage()});
    throw new CopyRunError('Auth identity seed was refused or its outcome is unknown; rerun to reconcile by inspection', {snapshotId}, {status: 'stopped', cause: error});
  }
  if (!state) throw new CopyRunError('Auth identity seed is not visible after the write', {snapshotId}, {status: 'failed'});
  const usage = metered.usage();
  workDir.appendLedger('target', {step: 'auth-seed', snapshotId, status, phase: state.phase, orphanTombstones: orphans.length, ...usage});
  return {status, phase: state.phase, identities: manifest.authManifest.identities.length, events: manifest.authManifest.events.length, orphanTombstones: orphans.length, ...usage};
}

/**
 * A target attempt starts whenever import finds a target without an import
 * identity (an empty or replacement database): its `begin` ledger entry is
 * `initialized`, or `unknown` when that first write's reply was lost. What is
 * written is decided by the receipts on the target, never by these local
 * records; attempts only keep completion records and progress honest across a
 * "Discard and restart" that reuses the same sealed export.
 */
export const isImportAttemptStart = entry => entry.step === 'import' && entry.phase === 'begin' && (entry.status === 'initialized' || entry.status === 'unknown');
const completionPattern = /^complete-\d{4}\.json$/;
/** The newest local import completion record for a snapshot, or null. */
export function latestImportCompletion(workDir, snapshotId) {
  const names = workDir.list('import/' + snapshotId).filter(name => completionPattern.test(name));
  return names.length ? workDir.readJson(`import/${snapshotId}/${names.at(-1)}`) : null;
}
/** Local import progress: the current target attempt, its last chunk entry, and whether that attempt has a completion record. */
export function importProgress(workDir, snapshotId) {
  let attempt = 0, lastChunk = null;
  for (const entry of workDir.scanLedger('target')) {
    if (entry.snapshotId !== snapshotId || entry.step !== 'import') continue;
    if (isImportAttemptStart(entry)) { attempt++; lastChunk = null; }
    else if (entry.phase === 'chunk') lastChunk = entry;
  }
  const completion = latestImportCompletion(workDir, snapshotId);
  return {attempt, lastChunk, completion, complete: completion !== null && completion.targetAttempt === attempt};
}

/**
 * Read-only proof, in one statement, that this target holds the complete import a
 * local record claims: this snapshot's import identity bound to this manifest's
 * import-time schema and carrying its completion record (an identity without
 * that binding, or a table without the column, is never confirmed), every
 * receipt carrying the same binding, this generation's Auth
 * identity gate open, the total receipt count, and every table's head receipt
 * hash. Receipts are admitted only in hash-chain order and each chunk hash
 * commits to its predecessor, so the heads and the total pin every receipt.
 */
async function confirmImport(db, manifest) {
  const p = manifest.pins, heads = manifest.tables.filter(table => table.chunkCount).map(table => [table.key, table.chunkCount - 1, table.headChunkHash]);
  const result = await db.prepare(`SELECT EXISTS(SELECT 1 FROM _d1_import_state WHERE id=1 AND snapshot_id=? AND catalog_hash=? AND import_schema_hash=? AND completed_at IS NOT NULL) AS identity,
NOT EXISTS(SELECT 1 FROM _d1_import_chunk WHERE import_schema_hash IS NOT ?) AS bound,
EXISTS(SELECT 1 FROM app_auth_sync_control WHERE id=1 AND source_id=? AND namespace=? AND generation=? AND snapshot_id=? AND catalog_hash=? AND phase='identity-ready') AS ready,
(SELECT count(*) FROM _d1_import_chunk) AS receipts,
(SELECT count(*) FROM json_each(?) e JOIN _d1_import_chunk c ON c.table_name=json_extract(e.value,'$[0]') AND c.sequence=json_extract(e.value,'$[1]') AND c.chunk_hash=json_extract(e.value,'$[2]')) AS heads`)
    .bind(p.snapshotId, p.catalogHash, manifest.importSchemaHash, manifest.importSchemaHash, p.sourceId, p.namespace, p.generation, p.snapshotId, p.catalogHash, JSON.stringify(heads)).all();
  if (result?.success !== true || !Array.isArray(result.results) || result.results.length !== 1) throw new Error('invalid import confirmation receipt');
  const row = result.results[0];
  return {confirmed: row.identity === 1 && row.bound === 1 && row.ready === 1 && row.receipts === manifest.chunkCount && row.heads === heads.length, identity: row.identity === 1, bound: row.bound === 1, identityReady: row.ready === 1, receipts: row.receipts, heads: row.heads};
}

/**
 * Apply every chunk in dependency order, reading one page file at a time. Each
 * chunk's receipt is read before anything is written; an acknowledged chunk is
 * skipped with no write, and an unknown outcome stops the run. The next run
 * reconciles it by receipt.
 *
 * A local completion record is only a hint: `already-imported` is returned when
 * the target confirms it. Any other target (an empty replacement, a different
 * database) gets a real, resumable import of the same sealed export.
 */
export async function importSnapshot(workDir, catalog, {snapshotId, target, signal}) {
  const root = 'import/' + snapshotId, started = Date.now();
  const {manifest, orphans} = await loadManifest(workDir, catalog, snapshotId), contract = createContract(catalog), metered = meterD1(target.db), db = metered.db;
  const ledger = (fields, before) => workDir.appendLedger('target', {step: 'import', snapshotId, ...fields, ...usageDelta(before, metered.usage())});

  let before = metered.usage();
  const progress = importProgress(workDir, snapshotId);
  if (progress.complete) {
    let confirmation = null;
    // Read-only; an unreadable target (for example one without the schema) falls through to the checks below, which name the problem.
    try { confirmation = await confirmImport(db, manifest); } catch { /* not confirmed */ }
    ledger({phase: 'confirm', status: confirmation === null ? 'unreadable' : confirmation.confirmed ? 'confirmed' : 'not-confirmed', ...(confirmation ? {receipts: confirmation.receipts, heads: confirmation.heads, identity: confirmation.identity, identityReady: confirmation.identityReady} : {})}, before);
    if (confirmation?.confirmed) return {...progress.completion, status: 'already-imported', confirmedBy: 'target'};
  }
  const {createAuthIdentitySync} = await loadRuntime();
  const {seal} = readExportSeal(workDir, catalog, snapshotId), pages = pageSource(workDir, catalog, snapshotId);

  before = metered.usage();
  const state = await assertImportTarget(db, manifest);
  const auth = createAuthIdentitySync(db, authOptions(manifest.pins));
  let seed;
  try { seed = await auth.inspectSeed(manifest.authManifest); }
  catch (error) { throw new CopyRunError('target Auth seed does not match this snapshot', {snapshotId}, {cause: error}); }
  if (!seed) throw new CopyRunError('target Auth identities are not seeded for this snapshot; run auth-seed first', {snapshotId});
  if (!state) {
    // A first write is admitted only into a database holding no application rows.
    const populated = await db.prepare('SELECT ' + contract.tables.map(table => `EXISTS(SELECT 1 FROM ${quote(table.target)})`).join('+') + ' AS populated').all();
    if (populated.results?.[0]?.populated !== 0) throw new CopyRunError('target already contains application rows without an import identity', {populatedTables: Number(populated.results?.[0]?.populated) || 0});
    // The identity records the import-time schema it begins under, and is not written while a post-import trigger exists.
    try { await beginImport(db, {snapshotId: manifest.pins.snapshotId, catalogHash: manifest.pins.catalogHash, ...importGuardOf(manifest)}); }
    catch (error) {
      ledger({phase: 'begin', status: 'unknown'}, before);
      throw new CopyRunError(/conflict/.test(error?.message ?? '') ? 'target already contains a different snapshot; a copy needs an empty target database' : 'import initialisation outcome is unknown; rerun to reconcile by reading the import identity', {snapshotId}, {status: 'stopped', cause: error});
    }
  }
  ledger({phase: 'begin', status: state ? 'already-initialized' : 'initialized'}, before);
  if (!workDir.exists(root + '/started.json')) workDir.writeNew(root + '/started.json', {version: 2, snapshotId, manifestHash: manifest.hash, chunks: manifest.chunkCount, transport: target.transport, startedAt: new Date().toISOString()});

  // An unknown outcome left by the previous run on this target is settled by its receipt before any other call.
  // A target that had no import identity holds no receipt: an unknown outcome on a discarded database is not its concern.
  const previous = state ? progress.lastChunk : null;
  if (previous?.status === 'unknown') {
    before = metered.usage();
    const receipt = await db.prepare('SELECT chunk_hash FROM _d1_import_chunk WHERE table_name=? AND sequence=?').bind(previous.table, previous.sequence).all();
    const expected = referencedChunk(workDir, snapshotId, seal, previous.table, previous.sequence), found = receipt.results?.[0]?.chunk_hash ?? null;
    if (found !== null && found !== expected) throw new CopyRunError('target holds a different chunk under this receipt', {table: previous.table, sequence: previous.sequence}, {status: 'failed'});
    ledger({phase: 'reconcile', table: previous.table, sequence: previous.sequence, status: found === null ? 'receipt-absent' : 'receipt-committed'}, before);
  }

  const totals = {applied: 0, skipped: 0, rows: 0}, guard = importGuardOf(manifest);
  for (const summary of manifest.tables) {
    const stream = createTableStream(catalog, {pins: manifest.pins, key: summary.key, maxChunkBytes: summary.maxChunkBytes, expected: summary});
    for await (const {page, reference} of pages(summary.key)) {
      let chunk;
      try { ({chunk} = stream.accept(page, reference)); }
      catch (error) { throw new CopyRunError('exported page does not match the manifest', {table: summary.key}, {cause: error}); }
      if (!chunk) continue;
      // The signed transport accepts at most 100 statements per batch; the export already sized pages for that.
      if (chunk.statements.length + 1 > 100) throw new CopyRunError('a chunk exceeds one bounded D1 batch', {table: chunk.table, sequence: chunk.sequence});
      if (signal?.aborted) throw new CopyRunError('import interrupted between chunks; rerun to resume', {snapshotId, applied: totals.applied, skipped: totals.skipped}, {status: 'stopped'});
      before = metered.usage();
      let outcome;
      // The receipt carries the binding; the target's receipt guard refuses the batch while a post-import trigger exists.
      try { outcome = await applyChunk(db, contract, chunk, guard); }
      catch (error) {
        // Once a batch was dispatched the write may have committed: never sent again without reading the receipt.
        const dispatched = metered.usage().batches > before.batches, text = causeText(error);
        // Only the target's own refusal, quoted in the error, proves that nothing was written. Over the private transport
        // every failure reads alike, so there it stays an unknown outcome, settled by the receipt on the next run.
        const refusal = dispatched ? (text.includes(IMPORT_REFUSALS.trigger) ? 'trigger' : text.includes(IMPORT_REFUSALS.binding) ? 'binding' : null) : null;
        // Read-only, failure path only: is a post-import trigger installed now? Reported on its own, never as proof.
        let waiting = 0;
        try { waiting = Number((await db.prepare(POST_IMPORT_TRIGGERS_SQL).bind(JSON.stringify(manifest.deferredTriggers)).all()).results?.[0]?.n) || 0; } catch { waiting = 0; }
        ledger({phase: 'chunk', table: chunk.table, sequence: chunk.sequence, status: !dispatched ? 'not-written' : refusal ? 'refused' : 'unknown', ...(waiting ? {postImportTriggers: waiting} : {})}, before);
        const fields = {snapshotId, table: chunk.table, sequence: chunk.sequence, ...(waiting ? {postImportTriggers: waiting} : {}), applied: totals.applied, skipped: totals.skipped}, now = waiting ? `. Separately: ${waiting} post-import trigger(s) are installed on the target now; drop them (names: postImport.triggers in schema/index.json) before running import again` : '';
        if (refusal === 'trigger') throw new CopyRunError('a post-import trigger is installed on the target: the chunk was refused by the target and nothing of it was written. Drop the trigger (names: postImport.triggers in schema/index.json) and run import again; it resumes by receipt', fields, {status: 'stopped', cause: error});
        if (refusal === 'binding') throw new CopyRunError("the chunk was refused by the target: its receipt is a receipt without this import's binding (another importer, for example an older version of this tool, is writing to this import), so nothing of it was written. Only this tool version can continue this import" + now, fields, {status: 'stopped', cause: error});
        if (!dispatched && /receipt without this import binding/i.test(text)) throw new CopyRunError("this target holds a receipt without this import's binding (written by another importer, for example an older version of this tool): it cannot be adopted. Start again with an empty database" + now, fields, {status: 'stopped', cause: error});
        throw new CopyRunError((dispatched ? 'chunk outcome is unknown; rerun to reconcile it by receipt before anything else is written' : 'chunk was refused before any write') + now, fields, {status: 'stopped', cause: error});
      }
      if (outcome.status === 'applied') totals.applied++; else totals.skipped++;
      totals.rows += chunk.rowCount;
      ledger({phase: 'chunk', table: chunk.table, sequence: chunk.sequence, status: outcome.status, rows: chunk.rowCount, chunkHash: chunk.hash}, before);
    }
    try { stream.finish(); }
    catch (error) { throw new CopyRunError('exported pages do not match the manifest', {table: summary.key}, {cause: error}); }
  }

  // Application completion, recorded on the target before the Auth gate may open: one statement checks that every
  // receipt of this manifest is present under this binding (count and every table's head) and writes completed_at once.
  // The post-import files require that record; a target restored to an earlier point loses it with the receipts.
  before = metered.usage();
  let completion;
  try {
    completion = await completeImport(db, {snapshotId: manifest.pins.snapshotId, catalogHash: manifest.pins.catalogHash, importSchemaHash: manifest.importSchemaHash, chunkCount: manifest.chunkCount,
      heads: manifest.tables.filter(table => table.chunkCount).map(table => [table.key, table.chunkCount - 1, table.headChunkHash])});
  } catch (error) {
    // Read-only, failure path only: how many receipts the target holds now (over the transport a refusal reads like any failure).
    let receipts = null;
    try { receipts = Number((await db.prepare('SELECT count(*) AS n FROM _d1_import_chunk').all()).results?.[0]?.n); } catch { receipts = null; }
    // Only the statement's own refusal, quoted in the error of that request, proves that nothing was recorded. A count read
    // afterwards says nothing about whether the request committed; it is reported on its own.
    const refused = /import completion refused/.test(causeText(error));
    ledger({phase: 'complete', status: refused ? 'refused' : 'unknown', ...(Number.isSafeInteger(receipts) ? {receipts} : {})}, before);
    const now = Number.isSafeInteger(receipts) ? ` Separately: the target holds ${receipts} of ${manifest.chunkCount} receipts now.` : '';
    throw new CopyRunError(refused ? `import completion refused: the target does not hold every receipt of this import under its binding (${receipts ?? 'unknown'} of ${manifest.chunkCount} receipts). Nothing was recorded and the Auth gate stays closed: was the target restored or written to by another importer? Run import again; it reads every receipt` : 'import completion outcome is unknown; run import again: it checks the receipts again and records completion once.' + now, {snapshotId, receipts, chunks: manifest.chunkCount}, {status: 'stopped', cause: error});
  }
  ledger({phase: 'complete', status: completion.status}, before);

  // Replay every retained source deletion, then close the identity gate.
  let delivered = 0;
  before = metered.usage();
  try {
    for (const event of manifest.authManifest.events) {
      if (await auth.inspect(event)) continue;
      await auth.deliver(event); delivered++;
    }
    // Every historical orphan must already carry its terminal barrier before the identity gate opens.
    if (await auth.inspectOrphans(orphans) !== orphans.length) throw new Error('historical orphan barriers missing; run auth-seed first');
    if ((await auth.inspectSeed(manifest.authManifest))?.phase !== 'identity-ready') await auth.finishSeed(manifest.authManifest);
  } catch (error) {
    ledger({phase: 'auth-finish', status: 'unknown', delivered}, before);
    throw new CopyRunError('Auth identity reconciliation was refused or its outcome is unknown; rerun to reconcile by inspection', {snapshotId}, {status: 'stopped', cause: error});
  }
  ledger({phase: 'auth-finish', status: 'identity-ready', delivered}, before);

  const usage = {calls: 0, rowsRead: 0, rowsWritten: 0};
  for (const entry of workDir.scanLedger('target')) if (entry.snapshotId === snapshotId && ['import', 'auth-seed'].includes(entry.step)) for (const k of Object.keys(usage)) usage[k] += entry[k] ?? 0;
  // One record per completed target attempt; an earlier attempt's record is kept, never overwritten.
  const complete = {version: 3, snapshotId, manifestHash: manifest.hash, targetAttempt: importProgress(workDir, snapshotId).attempt, tables: manifest.tables.length, chunks: manifest.chunkCount, rows: manifest.rowCount, authEventsDelivered: delivered, phase: 'identity-ready', target: {...usage, sizeAfter: metered.usage().sizeAfter}, completedAt: new Date().toISOString()};
  workDir.writeNew(`${root}/${nextNumbered(workDir, root, 'complete')}.json`, complete);
  return {...complete, status: 'imported', applied: totals.applied, skipped: totals.skipped, elapsedMs: Date.now() - started};
}

/** Operator-applied freeze or release files for one operation, written like the schema files. Applies nothing. */
export async function emitFreezeSql(workDir, catalog, {snapshotId, operationId, kind}) {
  if (kind === 'freeze' && !importProgress(workDir, snapshotId).complete) throw new CopyRunError('import is not complete for this snapshot', {snapshotId});
  const {manifest} = await loadManifest(workDir, catalog, snapshotId);
  if (kind === 'release' && !workDir.exists(`freeze/${operationId}/index.json`) && !workDir.exists(`verify/${operationId}/started.json`)) throw new CopyRunError('unknown operation id: emit a release only for a freeze of this work directory', {operationId});
  const root = `${kind}/${operationId}`;
  if (workDir.exists(root)) throw new CopyRunError(`${kind} files were already emitted for this operation; nothing is overwritten`, {operationId});
  if (kind === 'freeze' && workDir.exists(`verify/${operationId}/started.json`)) throw new CopyRunError('this operation id was already used; freeze with a new one', {operationId});
  const emitted = kind === 'freeze' ? copyFreezeSqlFiles(catalog, manifest, {operationId}) : copyReleaseSqlFiles(catalog, manifest, {operationId});
  const files = emitted.files.map(file => ({name: file.name, statements: file.statements, ...workDir.writeNew(`${root}/${file.name}`, file.text)})).map(({artifact, ...file}) => file);
  const core = {version: 1, kind, snapshotId, operationId, manifestHash: manifest.hash, ...(kind === 'freeze' ? {frozenSchemaHash: emitted.frozenSchemaHash, guards: emitted.guards, guardedTables: emitted.guardedTables} : {baselineSchemaHash: emitted.baselineSchemaHash}), files, createdAt: new Date().toISOString()};
  workDir.writeNew(`${root}/index.json`, {...core, hash: hashOf(core)});
  return core;
}

/** Operations this work directory knows for a snapshot: emitted freezes and started verifications. */
function knownOperations(workDir, snapshotId) {
  const ids = new Set();
  for (const id of workDir.list('freeze')) if (workDir.exists(`freeze/${id}/index.json`) && workDir.readJson(`freeze/${id}/index.json`).snapshotId === snapshotId) ids.add(id);
  for (const id of workDir.list('verify')) if (workDir.exists(`verify/${id}/started.json`) && workDir.readJson(`verify/${id}/started.json`).snapshotId === snapshotId) ids.add(id);
  return [...ids].sort();
}

/**
 * Freeze, verify, release. The result and its hash are written to the work
 * directory; anything short of a complete proof is a failure.
 *
 * Through a binding (local rehearsal) the tool installs and releases the freeze
 * itself. Through the signed transport, or for an emitted operation, the freeze
 * must have been applied from `freeze --emit-sql` files; verification proves it
 * read-only, and the release is again an operator-applied file.
 */
export async function verifySnapshot(workDir, catalog, {snapshotId, target, operationId, signal}) {
  if (!importProgress(workDir, snapshotId).complete) throw new CopyRunError('import is not complete for this snapshot', {snapshotId});
  const {manifest, orphans} = await loadManifest(workDir, catalog, snapshotId), metered = meterD1(target.db), db = metered.db, pages = pageSource(workDir, catalog, snapshotId);
  let operation = operationId ?? null;
  const emitted = id => workDir.exists(`freeze/${id}/index.json`);
  const operatorFreeze = target.transport === 'remote' || (operation !== null && emitted(operation));
  if (operatorFreeze && operation === null) {
    const open = knownOperations(workDir, snapshotId).filter(id => emitted(id) && !workDir.exists(`verify/${id}/result.json`) && !workDir.exists(`verify/${id}/failed.json`));
    if (open.length !== 1) throw new CopyRunError(open.length ? 'several emitted freezes are open; name one with --operation-id' : 'no emitted freeze for this snapshot: run freeze --emit-sql and apply its files first', {snapshotId, openFreezes: open.length});
    operation = open[0];
  }
  operation ??= randomUUID();
  if (!UUID.test(operation)) throw new CopyRunError('invalid operation id', {}, {status: 'usage'});
  if (operatorFreeze && !emitted(operation)) throw new CopyRunError('this operation has no emitted freeze files; the transport cannot install a freeze', {operationId: operation});
  const root = `verify/${operation}`;
  if (workDir.exists(root + '/result.json') || workDir.exists(root + '/failed.json')) throw new CopyRunError('this operation id already has a recorded outcome; use a new one', {operationId: operation});
  // Only an import made under this manifest's import-time schema is proven (read-only; the proof itself checks it again).
  let held = null;
  try { held = await targetSnapshot(db); } catch { held = null; /* an unreadable target is reported by the checks below */ }
  assertSameSnapshot(held, manifest.pins);
  assertImportBinding(held, manifest);
  // The proof is of the final schema. A target still on the import-time schema is named as such, read-only, before anything is recorded.
  if (manifest.deferredTriggers.length) {
    let shown = null;
    try { shown = await readTargetSchema(db, {signal}); } catch { /* the freeze inspection below reports an unreadable target */ }
    // The local completion record is only a hint (it may belong to a database that was since replaced): the advice to
    // apply the post-import files is given only to a target that itself confirms the completed import.
    let confirmation = null;
    if (shown?.hash === manifest.importSchemaHash) { try { confirmation = await confirmImport(db, manifest); } catch { confirmation = null; } }
    workDir.appendLedger('target', {step: 'verify', snapshotId, operationId: operation, phase: 'schema-phase', status: shown === null ? 'unreadable' : shown.hash !== manifest.importSchemaHash ? 'other' : confirmation?.confirmed ? 'import-time' : 'import-time-not-imported', ...metered.usage()});
    if (shown?.hash === manifest.importSchemaHash) {
      if (!confirmation?.confirmed) throw new CopyRunError('this target does not confirm the completed import of this snapshot (a replacement or a different database): run import on it; the post-import files and the proof come after', {snapshotId}, {status: 'stopped'});
      throw new CopyRunError('the post-import schema files are not applied: apply schema/post-import/*.sql in order, then verify', {snapshotId, postImportTriggers: manifest.deferredTriggers.length}, {status: 'stopped'});
    }
  }
  // A proof belongs to the target attempt it ran on: status counts it only for that attempt.
  const targetAttempt = importProgress(workDir, snapshotId).attempt;
  if (!workDir.exists(root + '/started.json')) workDir.writeNew(root + '/started.json', {version: 3, snapshotId, operationId: operation, manifestHash: manifest.hash, targetAttempt, freezeBy: operatorFreeze ? 'operator' : 'tool', startedAt: new Date().toISOString()});
  const record = (phase, status, before) => workDir.appendLedger('target', {step: 'verify', snapshotId, operationId: operation, phase, status, ...usageDelta(before, metered.usage())});
  // Terminal outcome of this operation id: recorded once.
  // `outcome` is "not-proven" (a reply showed a difference, or the freeze changed) or "interrupted" (a proof request got no reply).
  const fail = (reason, extra = {}, cause, outcome = 'not-proven') => {
    const failure = {version: 2, snapshotId, operationId: operation, manifestHash: manifest.hash, targetAttempt, outcome, reason, ...extra, failedAt: new Date().toISOString()};
    try { workDir.writeNew(root + '/failed.json', failure); } catch { /* keep the original failure */ }
    return new CopyRunError(reason, {snapshotId, operationId: operation, ...extra, detail: root + '/failed.json'}, {status: 'failed', cause});
  };
  // A read-only proof request that got no reply after its bounded repeats. Nothing was compared: this says nothing about the copy.
  const INTERRUPTED = 'the proof was interrupted: a read-only proof request failed or got no reply (transport failure, timeout or a database error; see the error record) in ' + (COPY_PROOF_RETRIES + 1) + ' attempts; no difference was found';
  // Not terminal: the freeze or its release is uncertain, and the same operation id must be inspected again.
  const uncertain = (reason, cause, extra = {}) => new CopyRunError(reason, {snapshotId, operationId: operation, released: false, ...extra}, {status: 'stopped', cause});
  const finish = (result, extra) => {
    if (result === null) return fail('copy is not proven: the target does not match the manifest', {released: extra.release?.by === 'tool'});
    if (result.status !== 'application-copy-verified' || result.pending.length) return fail('copy is not proven: verification is incomplete', {released: extra.release?.by === 'tool', pending: result.pending.length});
    const core = {version: 2, snapshotId, operationId: operation, targetAttempt, outcome: 'verified', result, ...extra, target: metered.usage(), completedAt: new Date().toISOString()};
    const written = workDir.writeNew(root + '/result.json', {...core, hash: hashOf(core)});
    workDir.writeNew(root + '/result.json.sha256', written.sha256 + '\n');
    return {operationId: operation, result, resultHash: result.hash, recordHash: hashOf(core), fileSha256: written.sha256, artifact: root + '/result.json', usage: metered.usage(), release: extra.release};
  };
  const settle = outcome => { if (outcome instanceof CopyRunError) throw outcome; return outcome; };

  if (operatorFreeze) {
    // (a) the expected freeze is installed, read-only through the transport; (b) proof in bounded read-only groups; (c) re-confirmed at the end.
    let before = metered.usage(), proof;
    try { proof = await inspectCopyFreeze(db, catalog, manifest, {operationId: operation, signal}); }
    catch (error) {
      if (isCopyCallError(error)) { record('inspect', 'unreadable', before); throw uncertain('the freeze could not be read (the request failed or got no reply; see the error record); nothing was changed, rerun verify with the same operation id', error); }
      record('inspect', 'mismatch', before); throw uncertain('the target does not show exactly this freeze (partly applied, different or changed); apply the remaining freeze files or release them', error);
    }
    record('inspect', proof.status, before);
    if (proof.status === 'absent') throw uncertain('the freeze is not installed: apply the files in freeze/' + operation + ' first');
    if (proof.status === 'released') throw fail('the freeze was released before verification; emit a new freeze', {released: true});
    before = metered.usage();
    let result;
    try { result = await verifyCopy(db, catalog, manifest, {pages, freeze: proof, signal, orphans}); }
    catch (error) {
      if (isCopyCallError(error)) {
        // Not an outcome of this operation: the operator's freeze is still installed and the same operation id can be proven again.
        record('proof', 'interrupted', before);
        const attempt = workDir.list(root).filter(name => name.startsWith('interrupted-')).length + 1;
        workDir.writeNew(`${root}/interrupted-${String(attempt).padStart(4, '0')}.json`, {version: 1, snapshotId, operationId: operation, outcome: 'interrupted', recordedAt: new Date().toISOString()});
        throw uncertain(INTERRUPTED + '. The freeze is still installed: rerun verify with the same operation id', error, {interrupted: true});
      }
      record('proof', 'not-proven', before);
      const changed = /freeze|schema fingerprint/i.test(error?.message ?? '');
      throw fail(changed ? 'copy is not proven: the freeze was released or changed during verification' : 'copy is not proven: the target does not match the manifest', {released: false, releaseBy: 'operator'}, error);
    }
    record('proof', result.status, before);
    return settle(finish(result, {release: {by: 'operator', state: 'pending', next: 'release --emit-sql --operation-id ' + operation}}));
  }

  let before = metered.usage(), proof, frozen = null;
  try {
    const current = await inspectCopyFreeze(db, catalog, manifest, {operationId: operation, signal});
    if (current.status === 'released') {
      // A proof whose release reply was lost: the release is now confirmed by inspection.
      const pending = workDir.list(root).filter(name => /^proof-pending-release-\d{4}\.json$/.test(name)).at(-1);
      record('freeze', 'already-released', before);
      if (!pending) throw new CopyRunError('this operation id was already released without a recorded proof; use a new one', {operationId: operation});
      const kept = workDir.readJson(root + '/' + pending);
      if (kept.interrupted) throw fail(INTERRUPTED + '. The freeze is released: run verify again', {released: true}, undefined, 'interrupted');
      return settle(finish(kept.result, {release: {by: 'tool', state: 'released', confirmedBy: 'inspection'}, releaseConfirmedBy: 'inspection'}));
    }
    if (current.status === 'absent') frozen = await freezeCopy(db, catalog, manifest, {operationId: operation, signal});
    proof = await inspectCopyFreeze(db, catalog, manifest, {operationId: operation, signal});
    if (proof.status !== 'frozen') throw new Error('freeze is not active');
  } catch (error) {
    if (error instanceof CopyRunError) throw error;
    record('freeze', 'unknown', before);
    throw uncertain('write freeze could not be confirmed; rerun with the same operation id to inspect it', error);
  }
  record('freeze', frozen ? 'frozen' : 'already-frozen', before);

  let result = null, mismatch = null;
  before = metered.usage();
  try { result = await verifyCopy(db, catalog, manifest, {pages, freeze: proof, signal, orphans}); }
  catch (error) { mismatch = error; }
  const interrupted = mismatch !== null && isCopyCallError(mismatch);
  record('proof', result?.status ?? (interrupted ? 'interrupted' : 'not-proven'), before);

  before = metered.usage();
  let released;
  try { released = await releaseCopyFreeze(db, catalog, manifest, {operationId: operation, signal}); }
  catch (error) {
    record('release', 'unknown', before);
    const attempt = workDir.list(root).filter(name => name.startsWith('proof-pending-release-')).length + 1;
    workDir.writeNew(`${root}/proof-pending-release-${String(attempt).padStart(4, '0')}.json`, {version: 2, snapshotId, operationId: operation, result, ...(interrupted ? {interrupted: true} : {}), recordedAt: new Date().toISOString()});
    throw uncertain('write freeze release outcome is unknown; the target may still be frozen, rerun with the same operation id', error);
  }
  record('release', 'released', before);
  if (interrupted) throw fail(INTERRUPTED + '. The freeze this run installed is released: run verify again', {released: true}, mismatch, 'interrupted');
  if (mismatch) throw fail('copy is not proven: the target does not match the manifest', {released: true}, mismatch);
  return settle(finish(result, {release: {by: 'tool', state: 'released'}, freeze: frozen ? {rowsRead: frozen.rowsRead, rowsWritten: frozen.rowsWritten, guards: frozen.guards, guardedTables: frozen.guardedTables, requestBytes: frozen.requestBytes} : null, releaseReceipt: {rowsRead: released.rowsRead, rowsWritten: released.rowsWritten}}));
}

/**
 * Read-only target inspection for `status --check-target`: the import identity and,
 * for every operation this work directory knows, whether its freeze is present,
 * released or changed. A confirmed release is recorded once.
 */
export async function inspectTarget(workDir, catalog, {target}) {
  const metered = meterD1(target.db), snapshots = [];
  for (const snapshotId of workDir.list('manifest')) {
    if (!workDir.exists(`manifest/${snapshotId}/summary.json`)) continue;
    const {manifest} = await loadManifest(workDir, catalog, snapshotId), operations = [];
    // Which step the target's schema is at: before the post-import triggers, final, or neither (a freeze, or a difference).
    let schema = 'unreadable';
    try { const shown = (await readTargetSchema(metered.db)).hash; schema = shown === manifest.targetSchemaHash ? 'final' : shown === manifest.importSchemaHash ? 'import-time' : 'other'; } catch { schema = 'unreadable'; }
    for (const operationId of knownOperations(workDir, snapshotId)) {
      let state;
      // On exactly the import-time schema no freeze is installed, whatever was emitted: a freeze needs the final schema.
      if (schema === 'import-time') state = 'absent';
      else try { state = (await inspectCopyFreeze(metered.db, catalog, manifest, {operationId})).status; }
      catch { state = 'partial-or-changed'; }
      if (state === 'released' && !workDir.exists(`release/${operationId}/confirmed.json`)) workDir.writeNew(`release/${operationId}/confirmed.json`, {version: 1, snapshotId, operationId, state, baselineSchemaHash: manifest.targetSchemaHash, confirmedAt: new Date().toISOString()});
      operations.push({operationId, freeze: state});
    }
    let identity = null;
    try { identity = await targetSnapshot(metered.db); } catch { identity = null; }
    snapshots.push({snapshotId, targetSnapshotId: identity?.snapshot_id ?? null, schema, operations});
  }
  const usage = metered.usage();
  workDir.appendLedger('target', {step: 'status-check', ...usage});
  return {snapshots, calls: usage.calls, rowsRead: usage.rowsRead, rowsWritten: usage.rowsWritten};
}
