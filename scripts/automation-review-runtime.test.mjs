import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, cpSync, rmSync, chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { runtimeManifest, installRuntime, runtimeBootstrap, participantNames } from './automation-review-runtime.mjs';
const root = mkdtempSync(join(tmpdir(), 'review-runtime-test-'));
after(() => rmSync(root, { recursive: true, force: true }));
const source = fileURLToPath(new URL('../docs/automations/grok-second-pass/', import.meta.url));
const sha = (s) => createHash('sha256').update(s).digest('hex');

test('checked-in bundle manifest covers the exact prompt and helper bytes', () => {
  assert.equal(readFileSync(join(source, 'runtime-manifest.json'), 'utf8'), runtimeManifest());
  // Every evidence helper named by the prompt must survive immutable install.
  const evidence=JSON.parse(readFileSync(join(source,'evidence/manifest.json'),'utf8'));
  const files=JSON.parse(runtimeManifest()).files;
  for(const [name,hash] of Object.entries(evidence)) assert.equal(files['evidence/'+name],hash);
});

test('installed prompt/helpers survive a later repository update without mixing versions', () => {
  const checkout = join(root, 'checkout'); cpSync(source, checkout, { recursive: true });
  const manifest = runtimeManifest(checkout), pin = sha(manifest);
  const first = installRuntime(checkout, join(root, 'installed'), pin);
  assert.equal(runtimeManifest(first.directory), manifest);
  assert.deepEqual(installRuntime(checkout, join(root, 'installed'), pin), first);
  writeFileSync(join(checkout, 'SWEEP.md'), 'later repository version');
  assert.throws(() => installRuntime(checkout, join(root, 'installed'), pin), /mismatch/);
  assert.equal(runtimeManifest(first.directory), manifest, 'old installed release remains intact');
  writeFileSync(join(checkout, 'runtime-manifest.json'), runtimeManifest(checkout));
  const next = installRuntime(checkout, join(root, 'installed'), sha(runtimeManifest(checkout)));
  assert.notEqual(next.directory, first.directory);
  assert.equal(runtimeManifest(first.directory), manifest);
});

test('wrong pins and modified installed bytes are rejected without replacing the original bundle', () => {
  const pin = sha(runtimeManifest());
  assert.throws(() => installRuntime(source, join(root, 'reject'), '0'.repeat(64)), /mismatch/);
  assert.throws(() => installRuntime(source, 'relative', pin), /Absolute/);
  const installed = installRuntime(source, join(root, 'tamper'), pin);
  chmodSync(join(installed.directory, 'SWEEP.md'), 0o644);
  writeFileSync(join(installed.directory, 'SWEEP.md'), 'tampered');
  assert.throws(() => installRuntime(source, join(root, 'tamper'), pin), /Installed runtime changed/);
  assert.equal(readFileSync(join(installed.directory, 'SWEEP.md'), 'utf8'), 'tampered', 'refuse rather than silently repair evidence of mutation');
});

function bootstrapRunner(pin, kind, home) {
  const prompt = runtimeBootstrap(pin, kind);
  assert.ok(Buffer.byteLength(prompt) <= 6144);
  const script = prompt.match(/<<'TSUKIMI_RUNTIME'\n([\s\S]+)\nTSUKIMI_RUNTIME/)[1]
    .replace('join(homedir(),', `join(${JSON.stringify(home)},`);
  return () => execFileSync(process.execPath, ['--input-type=module'], { input: script, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

function verifyBootstraps(directory, homeName, fileCount) {
  const pin = sha(runtimeManifest(directory));
  const home = join(root, homeName);
  const installed = installRuntime(directory, join(home, '.local/share/tsukimi-review'), pin);
  for (const kind of ['SWEEP', 'BATCH-LIVE']) {
    const run = bootstrapRunner(pin, kind, home);
    const expected = readFileSync(join(directory, kind + '.md'), 'utf8').split('\n---\n').slice(1).join('\n---\n');
    const result = run();
    assert.deepEqual(JSON.parse(result.split('\n')[0]), { runtime_manifest_sha256: pin, REVIEW_RUNTIME_DIR: installed.directory, prompt: kind + '.md', files: fileCount });
    assert.equal(result.slice(result.indexOf('\n') + 1), expected + '\n');
    const helper = join(installed.directory, 'evidence/daily-sync.mjs');
    const original = readFileSync(helper); chmodSync(helper, 0o644); writeFileSync(helper, 'modified');
    assert.throws(run, (error) => error.stdout === '' && /Runtime file mismatch/.test(error.stderr));
    writeFileSync(helper, original); chmodSync(helper, 0o444);
  }
}

test('saved bootstraps verify every file before emitting instructions and stay within the prompt budget', () => {
  verifyBootstraps(source, 'bootstrap-home', 12);
});

test('a matching manifest pin cannot authorize an unsupported file set', () => {
  const home=join(root,'unsupported-bootstrap-home');
  for(const mutation of ['missing','extra']) {
    const manifest=JSON.parse(runtimeManifest());
    if(mutation==='missing') delete manifest.files['evidence/coverage.mjs'];
    else manifest.files['extra.mjs']=sha('extra');
    const bytes=JSON.stringify(manifest),pin=sha(bytes);
    const directory=join(home,'.local/share/tsukimi-review',pin);
    mkdirSync(directory,{recursive:true});
    writeFileSync(join(directory,'runtime-manifest.json'),bytes);
    const run=bootstrapRunner(pin,'SWEEP',home);
    assert.throws(run,(error)=>error.stdout==='' && /Runtime schema mismatch/.test(error.stderr));
  }
});

// Oct 2 census: the reviewers' wrong chips were one-kana misreadings linked to
// a different known person (なっつ written as なっち → Nacchi; coach ちゃんりよ
// written as ちゃんりお → CR_rion). The saved bootstrap must carry the whole
// rule ahead of the bundle instructions it governs. Every clause is asserted:
// dropping the identity-matching or fallback sentence must fail, and a team
// roster may not become an absolute exclusion of a verified participant.
const participantNameRequirements = [
  "write a new row's raw_name exactly as the cited evidence spells it",
  'never respell it toward a known identity',
  'Link only an identity whose name, alias, handle or URL matches that evidence, or that a source explicitly ties to it',
  'A one-character difference (なっつ/なっち) is a different person until proven',
  'check the published team/coach list',
  "another team's roster alone does not prove participation here",
  'use the identity path or leave the participant unlinked with that blocker',
  'never link a lookalike',
];

test('saved bootstraps carry the complete participant-name policy before the preflight', () => {
  for (const rule of participantNameRequirements) assert.ok(participantNames.includes(rule), rule);
  assert.ok(!participantNames.includes('is not a chip here'), 'a roster is evidence, not an absolute exclusion');
  for (const kind of ['SWEEP', 'BATCH-LIVE']) {
    const prompt = runtimeBootstrap('a'.repeat(64), kind), preflight = prompt.indexOf("<<'TSUKIMI_RUNTIME'");
    assert.ok(preflight > 0 && prompt.slice(0, preflight).includes(participantNames), kind);
  }
});
