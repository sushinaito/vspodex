import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const runner = fileURLToPath(new URL('./test-postgres.sh', import.meta.url));
const database = 'postgresql://postgres:test-only@127.0.0.1:54329/tsukimi_pr_test';
const expectedSuites = [
  ['pnpm', '--filter', '@tsukimi/db', 'exec', 'vitest', 'run', '--config', 'vitest.postgres.config.ts'],
  ['pnpm', '--filter', 'web', 'exec', 'vitest', 'run', '--config', 'vitest.postgres.config.ts'],
  ['pnpm', '--filter', 'web', 'exec', 'vitest', 'run', '--config', 'vitest.postgres-0118.config.ts'],
  ['pnpm', '--filter', 'worker', 'exec', 'vitest', 'run', '--config', 'vitest.postgres.config.ts'],
  ['node', '--test', 'scripts/ops/chat-history-compact.postgres.integration.mjs'],
  ['node', '--test', 'scripts/ops/viewer-history-canary.postgres.integration.mjs'],
  ['node', '--test', 'scripts/ops/chatgpt-review-pull.postgres.integration.mjs'],
  ['node', '--test', 'scripts/ops/chatgpt-review-gateway-budget.postgres.integration.mjs'],
];

// Every provider/tool command is an owned fake. It records observable shell
// behavior; no tool falls through to Docker, PostgreSQL, a package or network.
const fakeTool = String.raw`
import { appendFileSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
const tool = basename(process.argv[1]), args = process.argv.slice(2), env = process.env;
const statePath = env.FAKE_STATE_FILE, eventsPath = env.FAKE_EVENTS_FILE;
let state = JSON.parse(readFileSync(statePath, 'utf8'));
function record(extra = {}) {
  appendFileSync(eventsPath, JSON.stringify({tool, args, finalReady: state.ready,
    appDatabasePresent: Object.hasOwn(env, 'DATABASE_URL'), database: env.TSUKIMI_TEST_DATABASE_URL ?? null,
    tls: env.TSUKIMI_TEST_POSTGRES_TLS ?? null, ca: env.TSUKIMI_TEST_POSTGRES_CA ?? null,
    caExists: !!env.TSUKIMI_TEST_POSTGRES_CA && existsSync(env.TSUKIMI_TEST_POSTGRES_CA), ...extra}) + '\n');
}
function save() { writeFileSync(statePath, JSON.stringify(state)); }
function stop(message) { console.error(message); process.exit(1); }
function option(values, flag, long) {
  const index = values.indexOf(flag); if (index >= 0) return values[index + 1];
  const extended = values.find(value => value.startsWith(long + '=')); if (extended) return extended.slice(long.length + 1);
  const attached = values.find(value => value.startsWith(flag) && value.length > flag.length && !value.startsWith('--'));
  return attached?.slice(flag.length);
}
if (tool === 'docker') {
  if (args[0] === 'run') {
    if (args[args.indexOf('--name') + 1] !== env.FAKE_CONTAINER_NAME) stop('unexpected container name');
    state.exists = true; state.ready = env.FAKE_SCENARIO === 'tls-query-failure'; save(); record();
    console.log('owned-fake-container');
  } else if (args[0] === 'rm') {
    if (args.join(' ') !== 'rm -f ' + env.FAKE_CONTAINER_NAME) stop('refusing unrelated cleanup');
    record(); state.exists = false; state.removed.push(args[2]); save();
  } else if (args[0] === 'exec') {
    const offset = args[1] === '-u' ? 3 : 1;
    if (!state.exists || args[offset] !== env.FAKE_CONTAINER_NAME) stop('unowned container exec');
    const command = args[offset + 1], commandArgs = args.slice(offset + 2);
    if (command === 'pg_isready') {
      const host = option(commandArgs, '-h', '--host'), port = option(commandArgs, '-p', '--port'), timeout = option(commandArgs, '-t', '--timeout');
      if (host === '127.0.0.1') {
        state.tcpProbes++;
        state.ready = env.FAKE_SCENARIO !== 'permanent-unready' &&
          (env.FAKE_SCENARIO === 'tls-query-failure' || state.tcpProbes >= 3);
      } else if (host === undefined) state.unixProbes++;
      else stop('readiness must use loopback');
      save(); record({kind: 'probe', host: host ?? null, port: port ?? null, timeout: timeout ?? null});
      process.exit(host === undefined || state.ready ? 0 : 1);
    }
    record({kind: command});
    if (command === 'psql') {
      if (!state.ready) stop('psql: error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: No such file or directory');
      if (env.FAKE_SCENARIO === 'tls-query-failure') stop('fixture TLS query failure');
    } else if (!['chown', 'chmod'].includes(command)) stop('unexpected docker exec command');
  } else if (args[0] === 'cp') {
    if (!state.exists || !args[2].startsWith(env.FAKE_CONTAINER_NAME + ':') || !existsSync(args[1])) stop('unowned copy');
    record();
  } else if (args[0] === 'logs') {
    if (args.join(' ') !== 'logs --follow ' + env.FAKE_CONTAINER_NAME) stop('unexpected logs command');
    record(); console.log('owned fixture PostgreSQL log');
  } else stop('unexpected Docker command');
} else if (tool === 'mktemp') {
  const path = join(env.FAKE_TEMP_ROOT, 'owned-temp-' + state.tempPaths.length);
  if (args.includes('-d')) mkdirSync(path); else writeFileSync(path, '');
  state.tempPaths.push(path); save(); record({path}); console.log(path);
} else if (tool === 'openssl') {
  record();
  writeFileSync(args[args.indexOf('-keyout') + 1], 'owned fake key');
  writeFileSync(args[args.indexOf('-out') + 1], 'owned fake certificate');
} else if (tool === 'timeout') {
  record();
  if (!['120s', '240s'].includes(args[0]) || args[1] !== 'pnpm') stop('unexpected timeout dispatch');
  const result = spawnSync(join(env.FAKE_BIN, 'pnpm'), args.slice(2), {env, timeout: 1000, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 16384});
  if (result.error || result.signal) stop('fake suite child exceeded its bound');
  process.exit(result.status ?? 1);
} else if (tool === 'pnpm' || tool === 'node') {
  record({kind: 'suite'});
  if (!state.ready) stop('suite attempted before final TCP readiness');
} else stop('unexpected fake tool');
`;

function runFixture(t, scenario) {
  const directory = mkdtempSync(join(tmpdir(), 'postgres-runner-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin'), temporary = join(directory, 'tmp');
  mkdirSync(bin); mkdirSync(temporary);
  for (const tool of ['docker', 'openssl', 'pnpm', 'node', 'timeout', 'mktemp']) {
    writeFileSync(join(bin, tool), '#!' + process.execPath + '\n' + fakeTool, { mode: 0o755 });
  }
  // A zero-delay owned sleep preserves each requested cadence in the trace.
  writeFileSync(join(bin, 'sleep'), '#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = 1 ] || exit 1\nprintf \'{"tool":"sleep","args":["1"]}\\n\' >> "$FAKE_EVENTS_FILE"\n', { mode: 0o755 });
  const statePath = join(directory, 'state.json'), eventsPath = join(directory, 'events.jsonl');
  writeFileSync(statePath, JSON.stringify({ exists: false, ready: false, tcpProbes: 0, unixProbes: 0, removed: [], tempPaths: [] }));
  writeFileSync(eventsPath, '');
  const runId = 'owned-' + basenameForRun(directory), name = 'tsukimi-pr-test-' + runId + '-1';
  // Intentionally supply a synthetic application URL, while excluding all
  // actual caller environment values and Node child-test mode.
  const environment = { PATH: bin + ':/usr/bin:/bin', HOME: directory, TMPDIR: temporary,
    GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: '1', DATABASE_URL: 'postgresql://forbidden.invalid/application-sentinel',
    FAKE_SCENARIO: scenario, FAKE_CONTAINER_NAME: name, FAKE_STATE_FILE: statePath,
    FAKE_EVENTS_FILE: eventsPath, FAKE_TEMP_ROOT: temporary, FAKE_BIN: bin };
  const result = spawnSync('/bin/bash', [runner], { env: environment, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 65536 });
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const events = readFileSync(eventsPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  t.diagnostic(JSON.stringify({scenario, status: result.status, signal: result.signal, tcpProbes: state.tcpProbes,
    unixProbes: state.unixProbes, suites: events.filter(event => event.kind === 'suite').length,
    tlsCommands: events.filter(event => event.tool === 'openssl').length,
    sqlCommands: events.filter(event => event.kind === 'psql').length, ownedCleanup: !state.exists && state.removed.length === 1,
    temporaryPathsRemaining: state.tempPaths.filter(path => existsSync(path)).length }));
  assert.equal(result.error, undefined, 'real shell runner must finish within five seconds');
  assert.equal(result.signal, null);
  assert.equal(state.exists, false, 'owned container must be removed on every exit');
  assert.deepEqual(state.removed, [name], 'cleanup must target only the owned container');
  assert.ok(state.tempPaths.every(path => !existsSync(path)), 'owned TLS/log paths must be removed');
  return { result, state, events, name };
}

function basenameForRun(directory) { return directory.slice(directory.lastIndexOf('/') + 1); }
function assertTcpProbes(events, count) {
  const probes = events.filter(event => event.kind === 'probe');
  assert.equal(probes.length, count);
  for (const probe of probes) {
    assert.equal(probe.host, '127.0.0.1', 'temporary Unix readiness is insufficient');
    assert.equal(probe.port, '5432');
    assert.equal(probe.timeout, '1', 'each readiness probe has a one-second bound');
  }
}

test('real PostgreSQL runner waits for final TCP then preserves every suite, fixture env and owned cleanup', t => {
  const { result, state, events } = runFixture(t, 'delayed-tcp');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state.tcpProbes, 3); assert.equal(state.unixProbes, 0); assertTcpProbes(events, 3);
  assert.equal(events.filter(event => event.tool === 'sleep').length, 2);
  const suites = events.filter(event => event.kind === 'suite');
  assert.deepEqual(suites.map(event => [event.tool, ...event.args]), expectedSuites);
  for (const suite of suites) {
    assert.equal(suite.appDatabasePresent, false); assert.equal(suite.database, database);
    assert.equal(suite.tls, 'true'); assert.equal(suite.caExists, true); assert.equal(suite.finalReady, true);
  }
  const firstTls = events.findIndex(event => event.tool === 'openssl');
  const finalProbe = events.findLastIndex(event => event.kind === 'probe');
  assert.ok(firstTls > finalProbe); assert.equal(events.filter(event => event.kind === 'psql').length, 2);
  const run = events.find(event => event.tool === 'docker' && event.args[0] === 'run');
  assert.ok(run.args.includes('127.0.0.1:54329:5432'));
  assert.ok(!run.args.some(value => value.includes('DATABASE_URL')));
});

test('real PostgreSQL runner stops after30 failed TCP probes without TLS, SQL or suites and cleans up', t => {
  const { result, state, events } = runFixture(t, 'permanent-unready');
  assert.notEqual(result.status, 0); assert.equal(state.tcpProbes, 30); assert.equal(state.unixProbes, 0); assertTcpProbes(events, 30);
  assert.match(result.stderr, /did not become ready/i);
  assert.equal(events.filter(event => event.tool === 'openssl' || event.kind === 'psql' || event.kind === 'suite').length, 0);
  assert.equal(events.filter(event => event.tool === 'sleep').length, 30);
});

test('real PostgreSQL runner propagates TLS query failure before suites and removes owned fixture paths', t => {
  const { result, events } = runFixture(t, 'tls-query-failure');
  assert.notEqual(result.status, 0); assert.match(result.stderr, /fixture TLS query failure/);
  assert.equal(events.filter(event => event.kind === 'psql').length, 1);
  assert.equal(events.filter(event => event.kind === 'suite').length, 0);
  assert.equal(events.filter(event => event.tool === 'openssl').length, 1);
});
