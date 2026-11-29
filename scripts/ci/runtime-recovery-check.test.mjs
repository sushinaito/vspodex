import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runRecoveryCase, within } from './runtime-recovery-worker.mjs';
import { runRecoveryChecks } from './runtime-recovery-check.mjs';

function directory(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'recovery-harness-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// Harness self-tests only: this small client speaks to the loopback fixture.
// It is NOT evidence about postgres.js; the separate gate loads the installed
// driver without substitution. Keeping this factory self-contained also lets
// conditional-export tests install distinct throwaway CJS/ESM packages.
function fixtureDriver(mode = 'ok') {
  return url => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(url).port) });
    socket.on('error', () => {});
    socket.on('connect', () => {
      if (mode !== 'startup-hang') socket.write(Buffer.from([0, 0, 0, 8, 0, 3, 0, 0]));
    });
    let rejectFirst;
    const first = new Promise((_, reject) => { rejectFirst = reject; });
    first.simple = () => first;
    first.canceller = () => {
      if (mode !== 'settlement-hang') rejectFirst({ code: '57014' });
      return mode === 'cancel-hang' ? new Promise(() => {}) : Promise.resolve();
    };
    return {
      unsafe(text) {
        if (text.includes('cancelled_initial')) return first;
        const next = new Promise(resolve => {
          socket.once('data', () => {
            if (mode === 'subsequent-hang') return;
            const body = Buffer.from((mode === 'wrong-query' ? 'select 1 as cancelled_initial' : text) + '\0');
            const header = Buffer.alloc(5);
            header[0] = 81;
            header.writeInt32BE(body.length + 4, 1);
            socket.once('data', () => resolve([{ n: 1 }]));
            socket.write(Buffer.concat([header, body]));
          });
        });
        next.simple = () => next;
        return next;
      },
      end() {
        if (mode === 'cleanup-hang') return new Promise(() => {});
        return new Promise(resolve => { socket.once('close', resolve); socket.end(); });
      },
    };
  };
}

async function runCase(t, mode, wrap = driver => driver) {
  const resultPath = path.join(directory(t), 'case.json');
  const check = await runRecoveryCase(wrap(fixtureDriver(mode), resultPath), resultPath, { entrypoint: 'fixture' }, {
    phaseMs: 100, cleanupMs: 100,
  });
  assert.deepEqual(JSON.parse(readFileSync(resultPath, 'utf8')), check);
  assert.equal(check.openFixtureSockets, 0);
  return check;
}

test('success requires only the replacement statement and completed cleanup', async t => {
  assert.equal((await runCase(t, 'ok')).passed, true);
  const wrong = await runCase(t, 'wrong-query');
  assert.equal(wrong.passed, false);
  assert.match(wrong.error, /abandoned query must never execute/);
});

for (const [mode, phase] of [
  ['startup-hang', 'startup'],
  ['cancel-hang', 'cancellation'],
  ['settlement-hang', 'cancelled-query-settlement'],
  ['subsequent-hang', 'subsequent-query'],
]) {
  test(`${phase} has an internal deadline and writes a failure`, async t => {
    const check = await runCase(t, mode);
    assert.equal(check.passed, false);
    assert.equal(check.failurePhase, phase);
    assert.match(check.error, new RegExp(`${phase} timed out`));
  });
}

test('primary failure is saved before hanging cleanup; sockets still close', async t => {
  let sawFailureBeforeCleanup = false;
  const check = await runCase(t, 'cancel-hang', (driver, resultPath) => url => {
    const sql = driver(url);
    sql.end = () => {
      const saved = JSON.parse(readFileSync(resultPath, 'utf8'));
      sawFailureBeforeCleanup = saved.failurePhase === 'cancellation' && /cancellation timed out/.test(saved.error);
      return new Promise(() => {});
    };
    return sql;
  });
  assert.ok(sawFailureBeforeCleanup);
  assert.match(check.error, /cancellation timed out/);
  assert.match(check.cleanupErrors[0], /driver-cleanup timed out/);
});

test('cleanup hang fails an otherwise successful case', async t => {
  const check = await runCase(t, 'cleanup-hang');
  assert.equal(check.passed, false);
  assert.equal(check.error, undefined);
  assert.match(check.cleanupErrors[0], /driver-cleanup timed out/);
});

test('synchronous cleanup throw does not replace the primary failure', async t => {
  const check = await runCase(t, 'settlement-hang', driver => url => {
    const sql = driver(url);
    sql.end = () => { throw new Error('shutdown threw'); };
    return sql;
  });
  assert.match(check.error, /cancelled-query-settlement timed out/);
  assert.deepEqual(check.cleanupErrors, ['shutdown threw']);
});

test('deadline handles synchronous throws and late promise rejections', async () => {
  await assert.rejects(within(() => { throw new Error('sync failure'); }, 100, 'sync'), /sync failure/);
  await assert.rejects(within(() => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 30)), 5, 'late-case'), /late-case timed out/);
  await new Promise(resolve => setTimeout(resolve, 50)); // No unhandled rejection.
});

function packageFixture(t, { cjs = '', esm = '' } = {}) {
  const root = directory(t);
  const pkg = path.join(root, 'packages/db/node_modules/postgres');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(root, 'packages/db/package.json'), '{"type":"module"}');
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({
    name: 'postgres', type: 'module', exports: { import: './esm.js', default: './cjs.cjs' },
  }));
  const factory = fixtureDriver.toString();
  writeFileSync(path.join(pkg, 'cjs.cjs'), `const { createConnection } = require('node:net');\n${cjs}\nmodule.exports = (${factory})();`);
  writeFileSync(path.join(pkg, 'esm.js'), `import { createConnection } from 'node:net';\n${esm}\nexport default (${factory})();`);
  // A local fixture revision, not a reproduction of the PR's commit identity.
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
  return root;
}

for (const broken of ['cjs', 'esm']) {
  test(`a broken ${broken} export cannot be hidden by the other passing export`, t => {
    const root = packageFixture(t, { [broken]: `throw new Error('${broken} load failed');` });
    const report = runRecoveryChecks(root);
    assert.equal(report.checks.length, 2);
    for (const check of report.checks) assert.equal(check.passed, check.entrypoint !== broken);
    assert.match(report.checks.find(check => check.entrypoint === broken).stderr, /load failed/);
    assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'output/runtime-recovery/results.json'), 'utf8')), report);
  });
}

test('both actual conditional exports must pass; resolved paths are recorded', t => {
  const root = packageFixture(t);
  const report = runRecoveryChecks(root);
  assert.deepEqual(report.checks.map(check => [check.entrypoint, check.passed]), [['cjs', true], ['esm', true]]);
  assert.match(report.checks[0].resolved, /cjs\.cjs$/);
  assert.match(report.checks[1].resolved, /esm\.js$/);
});

test('hung module load is killed, stale pass is discarded, and ESM still runs', t => {
  const root = packageFixture(t, { cjs: 'while (true) {}' });
  const output = path.join(root, 'output/runtime-recovery');
  mkdirSync(output, { recursive: true });
  writeFileSync(path.join(output, 'cjs.json'), '{"passed":true}');
  const report = runRecoveryChecks(root, { childTimeoutMs: 500 });
  assert.equal(report.checks[0].passed, false);
  assert.match(report.checks[0].processError, /exceeded 500ms.*driver-load/);
  assert.equal(report.checks[1].passed, true);
});

test('a child that reports success but leaks handles still fails', t => {
  const root = packageFixture(t, { cjs: 'setInterval(() => {}, 1000);' });
  const report = runRecoveryChecks(root, { childTimeoutMs: 500 });
  assert.equal(report.checks[0].phase, 'complete');
  assert.equal(report.checks[0].passed, false);
  assert.match(report.checks[0].processError, /exceeded 500ms/);
  assert.equal(report.checks[1].passed, true);
});
