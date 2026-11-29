import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localWebEnv } from './web-local.mjs';

test('copied and injected production credentials cannot drive ordinary previews', () => {
  const env = { DATABASE_URL: 'postgresql://secret@prod.supabase.co/prod' };
  assert.equal(new URL(localWebEnv(env).DATABASE_URL).hostname, '127.0.0.1');
  assert.equal(env.DATABASE_URL, 'postgresql://secret@prod.supabase.co/prod');
});
test('custom local ports are supported but remote hosts and host overrides fail closed', () => {
  const url = 'postgresql://postgres@localhost:55432/restored';
  assert.equal(localWebEnv({ TSUBAKI_LOCAL_DATABASE_URL: url }).DATABASE_URL, url);
  for (const url of ['postgresql://localhost.attacker.test/db',
    'postgresql://remote/db', 'https://localhost/db',
    'postgresql://localhost/db?host=remote']) {
    assert.throws(() => localWebEnv({ TSUBAKI_LOCAL_DATABASE_URL: url }));
  }
});
test('hosted debugging requires an explicit opt-in', () => {
  const env = { DATABASE_URL: 'postgresql://remote/db', TSUBAKI_ALLOW_EXTERNAL_DB: '1' };
  assert.deepEqual(localWebEnv(env), env);
});
