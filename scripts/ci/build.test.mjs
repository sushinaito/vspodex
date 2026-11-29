import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { runBuild } from './build.mjs';

test('CI builds replace inherited hosted credentials and propagate child failures', (t) => {
  const keys = ['DATABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY',
    'SENTRY_AUTH_TOKEN', 'SENTRY_DSN', 'NEXT_PUBLIC_SENTRY_DSN', 'NEXT_TELEMETRY_DISABLED'];
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) process.env[key] = 'must-not-be-used';
  t.after(() => { for (const key of keys) {
    if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
  } });
  for (const status of [0, 23]) {
    assert.equal(runBuild((command, args, options) => {
      assert.equal(args.at(-1), 'build');
      assert.ok(command);
      const result = spawnSync(process.execPath, ['-e', `
        process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(keys)}.map(key => [key, process.env[key]]))));
        process.exit(${status});
      `], { ...options, shell: false, encoding: 'utf8', stdio: 'pipe' });
      assert.deepEqual(JSON.parse(result.stdout), {
        DATABASE_URL: 'postgresql://placeholder', NEXT_PUBLIC_SUPABASE_URL: 'https://placeholder.supabase.co',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'placeholder', SENTRY_AUTH_TOKEN: '', SENTRY_DSN: '',
        NEXT_PUBLIC_SENTRY_DSN: '', NEXT_TELEMETRY_DISABLED: '1',
      });
      return result;
    }), status);
  }
});

test('missing executable or terminated build cannot produce a green gate', () => {
  assert.throws(() => runBuild(() => ({ error: new Error('missing executable') })), /missing executable/);
  assert.equal(runBuild(() => ({ status: null, signal: 'SIGTERM' })), 1);
});
