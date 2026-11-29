import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

export function runBuild(run = spawnSync) {
  const env = { ...process.env,
    DATABASE_URL: 'postgresql://placeholder',
    NEXT_PUBLIC_SUPABASE_URL: 'https://placeholder.supabase.co',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'placeholder',
    SENTRY_AUTH_TOKEN: '', SENTRY_DSN: '', NEXT_PUBLIC_SENTRY_DSN: '',
    NEXT_TELEMETRY_DISABLED: '1',
  };
  // pnpm run supplies its JS entry point. Direct invocation uses the installed
  // shim; that fixed command needs cmd.exe on Windows (no user interpolation).
  const pnpmEntry = process.env.npm_execpath;
  for (const args of [['build'], ['--filter', 'web', 'cf:build']]) {
    const result = run(pnpmEntry ? process.execPath : 'pnpm', pnpmEntry ? [pnpmEntry, ...args] : args, {
      cwd: fileURLToPath(new URL('../../', import.meta.url)), env, stdio: 'inherit',
      shell: !pnpmEntry && process.platform === 'win32',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.exitCode = runBuild(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
