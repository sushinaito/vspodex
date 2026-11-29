import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPacket, callAnthropic, processPacket, readKey, metadata } from './runner.mjs';
import { openLedger, requestBody } from './core.mjs';

const head = 'a'.repeat(40), base = 'b'.repeat(40);
const packet = { head, base, number: 1, author: 'sushinaito', fork: false, files: [{ path: 'apps/web/components/Count.tsx', before: 'export const count = 1;', after: 'export const count = 2;' }], context: [], diff: 'diff', instructions: 'Check correctness', intent: 'Fix count' };
const clean = { head, base, needsPro: false, reason: 'Complete', findings: [] };
const temp = () => mkdtempSync(join(tmpdir(), 'pr-review-runner-'));

test('review identity uses the live staging ref, not a stale PR base snapshot', () => {
  const pr = { number: 1, head: { sha: head, repo: { full_name: 'sushinaito/vspodex' } }, base: { sha: 'c'.repeat(40), ref: 'staging' }, user: { login: 'sushinaito' }, state: 'open', title: 'Fix', body: '' };
  assert.equal(metadata(pr, base).base, base);
  assert.throws(() => metadata(pr));
});

test('packet reads immutable git objects with dependency context, never working files', () => {
  const dir = temp(); const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  try {
    git('init', '-q'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture');
    mkdirSync(join(dir, 'apps/web/components'), { recursive: true });
    writeFileSync(join(dir, 'AGENTS.md'), 'Trusted instructions');
    writeFileSync(join(dir, 'apps/web/components/helper.ts'), 'export const count = 1;');
    writeFileSync(join(dir, 'apps/web/components/Count.tsx'), 'import { count } from "./helper";\nexport const n = count;');
    git('add', '.'); git('commit', '-qm', 'base'); const b = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, 'apps/web/components/Count.tsx'), 'import { count } from "./helper";\nexport const n = count + 1;');
    git('add', '.'); git('commit', '-qm', 'change'); const h = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, 'apps/web/components/Count.tsx'), 'WORKING TREE MUST NOT BE READ');
    const p = buildPacket(dir, { ...packet, base: b, head: h });
    assert.equal(p.incomplete, false); assert.equal(p.files.length, 1);
    assert.match(p.files[0].after, /count \+ 1/); assert.doesNotMatch(JSON.stringify(p), /WORKING TREE/);
    assert(p.context.some(x => x.path.endsWith('helper.ts')));
    assert.equal(p.instructions, 'Trusted instructions');
    git('restore', 'apps/web/components/Count.tsx');
    git('checkout', '-q', '--detach', b);
    writeFileSync(join(dir, 'base-only.txt'), 'intervening target change');
    git('add', 'base-only.txt'); git('commit', '-qm', 'base moved');
    assert.equal(buildPacket(dir, { ...packet, base: git('rev-parse', 'HEAD'), head: h }).incomplete, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('provider transport has bounded output, no retries, and refuses truncation, redirects and bad JSON', async () => {
  for (const mode of ['good', 'truncated', 'json', 'redirect', 'usage']) {
    let calls = 0;
    const invoke = () => callAnthropic(requestBody(packet), 'fixture-secret', async (url, init) => {
      calls++; assert.equal(url, 'https://api.anthropic.com/v1/messages'); assert.equal(init.redirect, 'error');
      const body = JSON.parse(init.body); assert.equal(body.max_tokens, 4096); assert(!body.tools);
      assert.equal(init.headers['x-api-key'], 'fixture-secret');
      if (mode === 'redirect') return new Response('', { status: 302 });
      return new Response(JSON.stringify({ model: body.model, stop_reason: mode === 'truncated' ? 'max_tokens' : 'end_turn', content: [{ type: 'text', text: mode === 'json' ? '{bad' : JSON.stringify(clean) }], usage: { input_tokens: 500, output_tokens: mode === 'usage' ? 5000 : 100 } }));
    });
    if (mode === 'good') assert.deepEqual((await invoke()).answer, clean);
    else await assert.rejects(invoke());
    assert.equal(calls, 1);
  }
});

test('stale head or base cannot publish success, and crash reservations do not retry', async () => {
  const dir = temp(); const published = []; let calls = 0;
  try {
    const ledger = openLedger(dir, { initialize: true });
    const adapters = { call: async () => { calls++; return clean; }, current: async () => ({ head, base: 'c'.repeat(40) }), publish: async result => published.push(result) };
    const r = await processPacket(packet, ledger, adapters);
    assert.equal(r.state, 'stale'); assert.equal(published.length, 0); assert.equal(calls, 1);
    await processPacket(packet, ledger, adapters); assert.equal(calls, 1);
    const another = { ...packet, number: 2 };
    ledger.reserve(another);
    const stopped = await processPacket(another, ledger, { ...adapters, current: async () => another });
    assert.equal(stopped.state, 'error'); assert.equal(calls, 1);
    ledger.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('routine result is saved before publishing; paid failures retain reservations', async () => {
  const dir = temp();
  try {
    const ledger = openLedger(dir, { initialize: true }); let published = 0;
    await processPacket(packet, ledger, { call: async () => clean, current: async () => packet, publish: async () => { assert(ledger.get(packet)); published++; } });
    assert.equal(published, 1); assert.equal(ledger.status().reservedUsd, 0.5);
    const p = { ...packet, number: 2 };
    await processPacket(p, ledger, { call: async () => { throw Error('network error'); }, current: async () => p, publish: async r => { assert.equal(r.state, 'error'); } });
    assert.equal(ledger.status().reservedUsd, 1); assert.equal(ledger.get(p).state, 'error');
    ledger.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('dotenv loading selects only the Anthropic key without executing shell text', () => {
  const dir = temp();
  try {
    const path = join(dir, '.env');
    writeFileSync(path, 'OPENAI_API_KEY=unrelated\nCLAUDE_API_KEY="fixture-key"\nelevenlabs=unrelated\n', { mode: 0o600 });
    assert.equal(readKey(path), 'fixture-key');
    writeFileSync(path, 'CLAUDE_API_KEY=$(touch bad)\n');
    assert.throws(() => readKey(path));
    assert.throws(() => requestBody({ ...packet, intent: 'sk-ant-' + 'a'.repeat(40) }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a daily cap defers an untouched revision until the next budget window', async () => {
  const dir = temp(); let now = Date.UTC(2026, 10, 6); let calls = 0;
  try {
    const ledger = openLedger(dir, { initialize: true, now: () => now });
    for (let number = 10; number < 14; number++) ledger.reserve({ ...packet, number });
    const adapters = { now: () => now, call: async () => { calls++; return clean; }, current: async () => packet, publish: async () => {} };
    const r = await processPacket(packet, ledger, adapters);
    assert.equal(r.deferred, true); assert.equal(calls, 0);
    await processPacket(packet, ledger, adapters); assert.equal(calls, 0);
    now += 86400000;
    const completed = await processPacket(packet, ledger, adapters);
    assert.equal(completed.state, 'success'); assert.equal(calls, 1);
    ledger.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('dependency resolution follows each snapshot and unreadable existing policy fails closed', async t => {
  const dir = temp(); const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  try {
    git('init', '-q'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture');
    mkdirSync(join(dir, 'apps/web/components/helper'), { recursive: true });
    writeFileSync(join(dir, 'AGENTS.md'), 'Trusted instructions');
    writeFileSync(join(dir, 'REVIEW.md'), 'Trusted review policy');
    writeFileSync(join(dir, 'apps/web/components/helper.ts'), 'export const count = 1;');
    writeFileSync(join(dir, 'apps/web/components/helper/index.ts'), 'export const count = 900;');
    writeFileSync(join(dir, 'apps/web/components/Count.tsx'), 'import { count } from "./helper"; export const n = count;');
    git('add', '.'); git('commit', '-qm', 'base'); const b = git('rev-parse', 'HEAD');
    unlinkSync(join(dir, 'apps/web/components/helper.ts'));
    writeFileSync(join(dir, 'apps/web/components/Count.tsx'), 'import { count } from "./helper"; export const n = count + 1;');
    git('add', '.'); git('commit', '-qm', 'change'); const h = git('rev-parse', 'HEAD');
    const p = buildPacket(dir, { ...packet, base: b, head: h });
    assert.equal(p.incomplete, false);
    await t.test('head fallback dependency is included', () => assert(p.context.some(x => x.path === 'apps/web/components/helper/index.ts' && x.after.includes('900'))));
    const policyBlob = git('rev-parse', b + ':REVIEW.md');
    unlinkSync(join(dir, '.git/objects', policyBlob.slice(0, 2), policyBlob.slice(2)));
    await t.test('existing unreadable policy is incomplete', () => assert.equal(buildPacket(dir, { ...packet, base: b, head: h }).incomplete, true));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a component activating an unchanged unread stylesheet escalates', () => {
  const dir = temp(); const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  try {
    git('init', '-q'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture');
    mkdirSync(join(dir, 'apps/web/components'), { recursive: true });
    writeFileSync(join(dir, 'AGENTS.md'), 'Trusted instructions');
    const styles = ['@import "https://example.test/style.css";', '.card {background:url(/api/search?q=x)}', '.card {background:image-set("/api/search?q=x" 1x)}'];
    styles.forEach((source, i) => writeFileSync(join(dir, `apps/web/components/remote${i}.css`), source));
    writeFileSync(join(dir, 'apps/web/components/Card.tsx'), 'export const n = 1;');
    git('add', '.'); git('commit', '-qm', 'base'); const b = git('rev-parse', 'HEAD');
    for (let i = 0; i < styles.length; i++) {
      writeFileSync(join(dir, 'apps/web/components/Card.tsx'), `import './remote${i}.css'; export const n = 1;`);
      git('add', '.'); git('commit', '-qm', `activate ${i}`);
      const p = buildPacket(dir, { ...packet, base: b, head: git('rev-parse', 'HEAD') });
      assert.equal(p.files.length, 1);
      assert.equal(p.incomplete, true);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('budget deferrals turning stale are saved without deferral metadata or publication', async () => {
  const dir = temp(); let calls = 0, published = 0;
  try {
    const ledger = openLedger(dir, { initialize: true });
    for (let number = 10; number < 14; number++) ledger.reserve({ ...packet, number });
    const changes = [{head:'c'.repeat(40)}, {base:'d'.repeat(40)}, {closed:true}];
    for (let i = 0; i < changes.length; i++) {
      const p = {...packet, number:i+1};
      const r = await processPacket(p, ledger, {call:async()=>{calls++;return clean;}, current:async()=>({...p,...changes[i]}),publish:async()=>{published++;}});
      assert.equal(r.state, 'stale'); assert(!('deferred' in r)); assert(!('retryAfter' in r));
      assert.deepEqual(ledger.get(p), r);
    }
    assert.equal(calls,0); assert.equal(published,0); assert.equal(ledger.status().reservedUsd,2);
    ledger.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
