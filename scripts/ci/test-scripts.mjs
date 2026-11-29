import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const D1_LIMITS_PRELOAD = new URL('../d1-migration/d1-limits-preload.mjs', import.meta.url).href;

// The D1 migration suites (scripts/d1-migration, about 45 minutes of local
// workerd D1) do not fit CI's finite job; the owner kept them out of the
// default run on 2026-10-02. `pnpm test:d1` runs them, one file at a time.
const D1_MIGRATION_DIR = 'd1-migration';

/** `d1Migration`: 'exclude' (default) leaves out `<root>/d1-migration`; 'only' returns just it. */
export function discoverScriptTests(root, { d1Migration = 'exclude' } = {}) {
  const files = [];
  const d1Dir = path.join(root, D1_MIGRATION_DIR);
  function walk(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory() && d1Migration === 'exclude' && file === d1Dir) continue;
      // Never follow symlinks into dependencies, backups or another checkout.
      if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') walk(file);
      else if (entry.isFile() && entry.name.endsWith('.test.mjs')) files.push(file);
    }
  }
  walk(d1Migration === 'only' ? d1Dir : root);
  return files.sort();
}

export function runScriptTests(root = fileURLToPath(new URL('../', import.meta.url)), run = spawnSync, { d1Migration = 'exclude' } = {}) {
  const files = discoverScriptTests(root, { d1Migration });
  if (!files.length) throw new Error(`No script tests discovered in ${root}`);
  console.log(`Discovered ${files.length} script test files.`);
  const env = { ...process.env };
  // A caller may itself be a Node test. Do not inherit its internal child-runner
  // mode: that suppresses a nested --test invocation's ordinary failure status.
  delete env.NODE_TEST_CONTEXT;
  // Every child test process preloads the hosted D1 limit guard: local
  // Miniflare D1 would otherwise run statements hosted D1 rejects at prepare
  // time (>32 function arguments, >100 parameters, >100 KB). It is lazy, so
  // suites that never load Miniflare are unaffected.
  // The D1 suites each start their own workerd and database fixtures; one at a
  // time keeps their timing assertions and memory use stable.
  const serial = d1Migration === 'only' ? ['--test-concurrency=1'] : [];
  const result = run(process.execPath, ['--import', D1_LIMITS_PRELOAD, ...serial, '--test', ...files], { stdio: 'inherit', env });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const d1Migration = process.argv.includes('--d1-migration') ? 'only' : 'exclude';
  try { process.exitCode = runScriptTests(undefined, spawnSync, { d1Migration }); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
