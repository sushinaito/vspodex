import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { discoverScriptTests, runScriptTests } from './test-scripts.mjs';

const D1_LIMITS_PRELOAD = new URL('../d1-migration/d1-limits-preload.mjs', import.meta.url).href;

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'script-suite-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('discovery is recursive, deterministic and excludes tool dependencies', t => {
  const root = fixture(t);
  for (const dir of ['nested path', 'node_modules', '.hidden']) mkdirSync(path.join(root, dir));
  for (const file of ['z.test.mjs', 'nested path/a.test.mjs', 'node_modules/no.test.mjs', '.hidden/no.test.mjs', 'not-a-test.mjs']) {
    writeFileSync(path.join(root, file), '');
  }
  assert.deepEqual(discoverScriptTests(root), [path.join(root, 'nested path/a.test.mjs'), path.join(root, 'z.test.mjs')].sort());
});

test('empty discovery and a failed child both fail the gate', t => {
  const root = fixture(t);
  assert.throws(() => runScriptTests(root), /No script tests/);
  const file = path.join(root, 'intentional failure.test.mjs');
  writeFileSync(file, "import {test} from 'node:test'; test('must fail', () => { throw new Error('fixture'); });");
  assert.equal(runScriptTests(root, (command, args, options) => {
    assert.equal(command, process.execPath);
    assert.deepEqual(args, ['--import', D1_LIMITS_PRELOAD, '--test', file]);
    return spawnSync(command, args, { ...options, stdio: 'pipe' });
  }), 1);
});

test('every script test process loads the hosted D1 limit preload', t => {
  // Local Miniflare D1 does not enforce hosted D1 prepare-time limits; the
  // preload makes every suite that uses local D1 reject what hosted D1 would.
  const root = fixture(t);
  writeFileSync(path.join(root, 'preload.test.mjs'), "import {test} from 'node:test'; import assert from 'node:assert/strict'; test('preloaded', () => assert.ok(globalThis[Symbol.for('tsukimi.d1HostedLimits.preload')]));");
  assert.equal(runScriptTests(root, (command, args, options) => spawnSync(command, args, { ...options, stdio: 'pipe' })), 0);
});

test('the D1 migration suites stay out of the default run and have their own runner', t => {
  // About 45 minutes of local workerd D1 suites: CI's 10-minute job cannot
  // hold them (owner decision 2026-10-02). They run through `pnpm test:d1`.
  const root = fixture(t);
  mkdirSync(path.join(root, 'd1-migration'));
  for (const file of ['a.test.mjs', 'd1-migration/b.test.mjs', 'd1-migration/c.test.mjs']) writeFileSync(path.join(root, file), '');
  assert.deepEqual(discoverScriptTests(root), [path.join(root, 'a.test.mjs')]);
  const only = [path.join(root, 'd1-migration/b.test.mjs'), path.join(root, 'd1-migration/c.test.mjs')];
  assert.deepEqual(discoverScriptTests(root, { d1Migration: 'only' }), only);
  let seen;
  assert.equal(runScriptTests(root, (command, args) => { seen = args; return { status: 0 }; }, { d1Migration: 'only' }), 0);
  assert.deepEqual(seen, ['--import', D1_LIMITS_PRELOAD, '--test-concurrency=1', '--test', ...only]);
});
