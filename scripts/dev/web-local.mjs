import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

export function localWebEnv(env) {
  // Hosted-data debugging remains an explicit opt-in. By default even an
  // inherited Cloud Agent secret or copied .env.local cannot select production.
  if (env.TSUBAKI_ALLOW_EXTERNAL_DB === '1') return { ...env };
  const databaseUrl = env.TSUBAKI_LOCAL_DATABASE_URL
    || 'postgresql://postgres@127.0.0.1:5432/tsubaki';
  const parsed = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    || parsed.searchParams.has('host')) {
    throw new Error('TSUBAKI_LOCAL_DATABASE_URL must point to local PostgreSQL.');
  }
  return { ...env, DATABASE_URL: databaseUrl };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = localWebEnv(process.env);
  console.log(env.TSUBAKI_ALLOW_EXTERNAL_DB === '1'
    ? '[dev] External database access explicitly enabled.'
    : '[dev] Using local PostgreSQL; hosted DATABASE_URL overrides are disabled.');
  const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
  const child = spawn(process.execPath, [webRequire.resolve('next/dist/bin/next'), 'dev', ...process.argv.slice(2)], {
    cwd: new URL('../../apps/web/', import.meta.url), env, stdio: 'inherit',
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  child.on('error', () => { console.error('[dev] Could not start pnpm.'); process.exitCode = 1; });
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
}
