import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRecoveryKey, sealArchive, openArchive } from './backup-archive.mjs';

function fixture(t) {
  const base = mkdtempSync(path.join(tmpdir(), 'backup-crypto-'));
  const root = path.join(base, 'private');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const f = { input: path.join(root, 'fixture.dump'), output: path.join(root, 'fixture.enc'), keyFile: path.join(root, 'key'), root };
  createRecoveryKey(f.keyFile);
  writeFileSync(f.input, Buffer.from('PGDMP synthetic private data 日本語'));
  return f;
}

test('archive round trip authenticates metadata and bytes, with exclusive output names', async t => {
  const f = fixture(t);
  const sealed = await sealArchive(f);
  const restored = path.join(f.root, 'restored.dump');
  const opened = await openArchive({ input: f.output, output: restored, keyFile: f.keyFile });
  assert.equal(opened.sha256, sealed.sha256);
  assert.deepEqual(readFileSync(restored), readFileSync(f.input));
  assert.throws(() => createRecoveryKey(f.keyFile), /EEXIST/);
  await assert.rejects(sealArchive(f), /overwrite/);
  await assert.rejects(openArchive({ input: f.output, output: restored, keyFile: f.keyFile }), /overwrite/);
});

test('wrong key and tampered archive release no plaintext or partial files', async t => {
  const f = fixture(t);
  await sealArchive(f);
  const restored = path.join(f.root, 'must-not-exist.dump');
  const otherKey = path.join(f.root, 'other-key');
  createRecoveryKey(otherKey);
  await assert.rejects(openArchive({ input: f.output, output: restored, keyFile: otherKey }));
  const encrypted = readFileSync(f.output); encrypted[encrypted.length - 20] ^= 1;
  writeFileSync(f.output, encrypted);
  await assert.rejects(openArchive({ input: f.output, output: restored, keyFile: f.keyFile }));
  assert.equal(existsSync(restored), false);
  assert.equal(readdirSync(f.root).some(name => name.includes('.partial-')), false);
});

test('unknown archive and truncated envelope fail before writing a destination', async t => {
  const f = fixture(t);
  writeFileSync(f.input, 'plain text is not a pg_dump archive');
  await assert.rejects(sealArchive(f), /custom-format/);
  writeFileSync(f.input, 'short');
  await assert.rejects(openArchive(f), /Truncated/);
  assert.equal(existsSync(f.output), false);
});

test('existing shared directories are rejected without changing their access', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  chmodSync(f.root, 0o750);
  assert.throws(() => createRecoveryKey(path.join(f.root, 'another-key')), /private backup directory/);
  await assert.rejects(sealArchive(f), /private backup directory/);
  assert.equal(statSync(f.root).mode & 0o777, 0o750);
  assert.equal(existsSync(f.output), false);
});
