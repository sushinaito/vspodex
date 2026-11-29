import test from 'node:test';
import * as core from './core.mjs';
const assertPassingResult = (...args) => core.assertPassingResult(...args);
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, validateAnswer, openLedger, requestBody, review, keyFor } from './core.mjs';

const head = 'a'.repeat(40), base = 'b'.repeat(40);
const file = { path: 'apps/web/components/Counter.tsx', before: 'export const n = 1;', after: 'export const n = 2;' };
const packet = () => ({ head, base, number: 1, author: 'sushinaito', fork: false, files: [file], context: [], diff: 'diff', intent: 'Fix counter', instructions: 'Review correctness.' });
const clean = () => ({ head, base, needsPro: false, reason: 'Complete context', findings: [] });
const temp = () => mkdtempSync(join(tmpdir(), 'pr-review-'));

test('sensitive paths/content and unknown inputs cannot enter the routine lane', () => {
  assert.equal(classify(packet()).lane, 'routine');
  for (const path of ['AGENTS.md', 'REVIEW.md', '.github/workflows/ci.yml', 'scripts/pr-review/core.mjs', 'packages/db/a.sql', 'apps/web/app/api/x/route.ts', 'apps/worker/src/index.ts', 'unknown.ts']) {
    assert.equal(classify({ ...packet(), files: [{ ...file, path }] }).lane, 'pro', path);
  }
  for (const after of ['fetch("/api")', 'const x = getSession()', 'setInterval(run, 1000)', 'import { x } from "@/lib/db"', 'const cache = unstable_cache(fn)', 'localStorage.setItem("token", x)', 'export async function x() {}']) {
    assert.equal(classify({ ...packet(), files: [{ ...file, after }] }).lane, 'pro', after);
  }
  assert.equal(classify({ ...packet(), fork: true }).lane, 'pro');
  assert.equal(classify({ ...packet(), author: 'someone' }).lane, 'pro');
  assert.equal(classify({ ...packet(), files: [{ ...file, oldPath: 'apps/web/lib/auth.ts' }] }).lane, 'pro');
  assert.equal(classify({ ...packet(), files: [] }).lane, 'pro');
  assert.equal(classify({ ...packet(), files: [{ ...file, binary: true }] }).lane, 'pro');
  assert.equal(classify({ ...packet(), files: [{ ...file, after: 'x'.repeat(70000) }] }).lane, 'pro');
  for (const path of ['README.md', 'docs/example.md', 'docs/verification/lightweight-review-plan.md', 'docs/new-workflow.md']) {
    assert.equal(classify({ ...packet(), files: [{ path, before: 'words', after: 'words updated' }] }).lane, 'pro', path);
  }
});

test('stylesheet requests require Pro instead of the presentation exemption', () => {
  const css = { path: 'apps/web/app/styles.css', before: '', after: '.card { color: red; }' };
  assert.equal(classify({ ...packet(), files: [css] }).lane, 'exempt');
  for (const after of ['@import "/api/search?q=hello";', '.card { background: url(/api/search?q=hello); }', '.card { background: URL("https://example.test/image"); }', '.card { background: image-set("/api/search?q=hello" 1x); }', '.card { background: u\\72l(/api/search?q=hello); }']) {
    assert.equal(classify({ ...packet(), files: [{ ...css, after }] }).lane, 'pro', after);
  }
});

test('output validation binds evidence and refuses malformed findings', () => {
  assert.deepEqual(validateAnswer(clean(), packet()), clean());
  for (const answer of [{ ...clean(), head: base }, { ...clean(), base: head }, { ...clean(), needsPro: 'false' }, { ...clean(), findings: [{ path: file.path, line: 500, priority: 1, title: 'bug', evidence: 'proof', fix: 'fix' }] }]) {
    assert.throws(() => validateAnswer(answer, packet()));
  }
  assert.throws(() => requestBody({ ...packet(), intent: 'x'.repeat(70000) }));
});

test('durable budget blocks overlaps, duplicates, fourth revision, missing state and corrupt state', () => {
  const dir = temp(); let now = Date.UTC(2026, 10, 6);
  try {
    assert.throws(() => openLedger(dir, { now: () => now }), /initializ/i);
    let ledger = openLedger(dir, { initialize: true, now: () => now });
    assert.throws(() => openLedger(dir, { now: () => now }), /lock/i);
    for (let i = 0; i < 3; i++) ledger.reserve({ ...packet(), head: String(i).repeat(40) });
    assert.throws(() => ledger.reserve({ ...packet(), head: '0'.repeat(40) }), /duplicate/i);
    assert.throws(() => ledger.reserve(packet()), /revision/i);
    ledger.reserve({ ...packet(), number: 2 });
    assert.throws(() => ledger.reserve({ ...packet(), number: 3 }), /daily/i);
    ledger.close();
    ledger = openLedger(dir, { now: () => now });
    assert.equal(ledger.status().reservedUsd, 2);
    ledger.close();
    const original = readFileSync(join(dir, 'ledger.json'), 'utf8');
    writeFileSync(join(dir, 'ledger.json'), '{bad');
    assert.throws(() => openLedger(dir, { now: () => now }), /ledger/i);
    writeFileSync(join(dir, 'ledger.json'), original);
    now -= 1000;
    assert.throws(() => openLedger(dir, { now: () => now }), /clock/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sixty retained reservations exhaust the rolling monthly ceiling', () => {
  const dir = temp(); let now = Date.UTC(2026, 10, 1);
  try {
    const ledger = openLedger(dir, { initialize: true, now: () => now });
    for (let day = 0; day < 15; day++) {
      for (let i = 0; i < 4; i++) ledger.reserve({ ...packet(), number: day * 4 + i + 1 });
      now += 86400000;
    }
    assert.equal(ledger.status().reservedUsd, 30);
    assert.throws(() => ledger.reserve({ ...packet(), number: 100 }), /monthly/i);
    ledger.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('findings get a separate verification call; failures never approve', async () => {
  const finding = { path: file.path, line: 1, priority: 1, title: 'Wrong count', evidence: 'Counter increases by two in normal use', fix: 'Use one' };
  let calls = 0;
  const result = await review(packet(), async body => { calls++; assert.equal(body.model, 'claude-sonnet-5-5'); assert.equal(body.tools, undefined); return { ...clean(), findings: [{ ...finding, ...(calls === 2 ? { candidateId: 'F1', title: 'Reworded count defect' } : {}) }] }; });
  assert.equal(calls, 2); assert.equal(result.state, 'failure');
  calls = 0;
  const passed = await review(packet(), async () => { calls++; return clean(); });
  assert.equal(calls, 1); assert.equal(passed.state, 'success');
  assert.equal((await review(packet(), async () => ({ ...clean(), needsPro: true }))).state, 'pending');
  await assert.rejects(review(packet(), async () => { throw Error('timeout'); }));
});


test('verification accepts stable candidate identity but refuses unrelated candidates', async () => {
  const finding = { path: file.path, line: 1, priority: 1, title: 'Wrong count', evidence: 'Count is two instead of one', fix: 'Use one' };
  for (const candidateId of ['F2', undefined]) {
    let calls = 0;
    await assert.rejects(review(packet(), async () => ({ ...clean(), findings: [{ ...finding, ...(++calls === 2 ? { candidateId } : {}) }] })));
  }
});

test('persisted successes require matching identities, evidence, reservation, and an owned merge lock', () => {
  const dir = temp();
  try {
    let ledger = openLedger(dir, { initialize: true });
    ledger.reserve(packet());
    const result = { version: 1, head, base, number: 1, lane: 'routine', state: 'success', published: true, at: new Date().toISOString(), answer: clean(), answers: [clean()] };
    ledger.record(packet(), result); ledger.close();
    const path = join(dir, 'ledger.json'); const original = JSON.parse(readFileSync(path, 'utf8'));
    for (const corrupt of [
      { ...original, results: { [keyFor(packet())]: { state: 'success', published: true, version: 1 } } },
      { ...original, results: { [keyFor(packet())]: { ...result, base: head } } },
      { ...original, attempts: [] },
      { ...original, results: { [keyFor(packet())]: { ...result, answer: undefined, answers: undefined } } },
    ]) {
      writeFileSync(path, JSON.stringify(corrupt));
      assert.throws(() => openLedger(dir), /result|evidence|reservation/i);
    }
    writeFileSync(path, JSON.stringify(original));
    ledger = openLedger(dir); ledger.close();
    const oid = 'c'.repeat(40);
    assert.throws(() => assertPassingResult(result, packet(), undefined, oid), /lock/i);
    assert.throws(() => assertPassingResult(result, packet(), oid, head), /lock/i);
    assert.throws(() => assertPassingResult({ ...result, head: base }, packet(), oid, oid), /identity/i);
    assert.doesNotThrow(() => assertPassingResult(result, packet(), oid, oid));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
