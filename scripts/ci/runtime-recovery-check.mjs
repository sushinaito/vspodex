/** Regression gate for #1139. Loopback only; never uses DATABASE_URL. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, cpSync, statSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Resolve with Node's real conditional exports from packages/db, not by
// importing the CommonJS entry from an .mjs file or guessing a sibling path.
const loaders = {
  cjs: `const postgres = require('postgres');
    import(process.argv[1]).then(({ runRecoveryCase }) =>
      runRecoveryCase(postgres, process.argv[2], { entrypoint: 'cjs', resolved: require.resolve('postgres') })
    ).then(check => { process.exitCode = check.passed ? 0 : 1; })
    .catch(error => { console.error(error.message); process.exitCode = 1; });`,
  esm: `import postgres from 'postgres';
    const { runRecoveryCase } = await import(process.argv[1]);
    const check = await runRecoveryCase(postgres, process.argv[2], { entrypoint: 'esm', resolved: import.meta.resolve('postgres') });
    process.exitCode = check.passed ? 0 : 1;`,
};

export function runRecoveryChecks(root = process.cwd(), { childTimeoutMs = 10_000 } = {}) {
  const output = path.join(root, 'output/runtime-recovery');
  mkdirSync(output, { recursive: true });
  const report = { node: process.version, source: null, checks: [] };
  const save = () => writeFileSync(path.join(output, 'results.json'), JSON.stringify(report, null, 2) + '\n');
  save();
  try {
    report.source = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 2000 }).trim();
  } catch (error) {
    report.checks.push({ name: 'source-revision', passed: false, error: error.message });
  }
  for (const [entrypoint, loader] of Object.entries(loaders)) {
    const resultPath = path.join(output, `${entrypoint}.json`);
    rmSync(resultPath, { force: true }); // Never accept a previous run's pass.
    const check = { name: 'cancel-initial-then-recover', entrypoint, passed: false, phase: 'driver-load' };
    report.checks.push(check);
    save();
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, [
      `--input-type=${entrypoint === 'esm' ? 'module' : 'commonjs'}`, '--eval', loader,
      new URL('./runtime-recovery-worker.mjs', import.meta.url).href, resultPath,
    ], {
      cwd: path.join(root, 'packages/db'), env, encoding: 'utf8',
      timeout: childTimeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    });
    try {
      Object.assign(check, JSON.parse(readFileSync(resultPath, 'utf8')));
    } catch {
      check.error = 'driver child did not write a valid result';
    }
    if (child.error || child.status !== 0) {
      check.passed = false;
      check.processError = child.error?.code === 'ETIMEDOUT'
        ? `driver child exceeded ${childTimeoutMs}ms (last phase: ${check.phase})`
        : child.error?.message ?? `driver child exited with status ${child.status}, signal ${child.signal}`;
      if (child.stderr) check.stderr = child.stderr.slice(-2048);
    }
    save(); // The second entry point still runs when the first fails or hangs.
  }
  return report;
}

function saveReplayInputs(root) {
  const output = path.join(root, 'output/runtime-recovery');
  // Tracked, explicitly allowlisted source only. No env, credentials, runtime
  // payloads or full node_modules. One-day private artifact; same source cap.
  const tracked = ['.github/workflows/ci.yml', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'patches', 'packages/db', 'apps/web/lib', 'apps/web/package.json', 'apps/web/tsconfig.json', 'apps/web/vitest.config.ts', 'apps/web/components/stream-live-state.tsx', 'apps/web/app/[locale]/_home-deadline.ts', 'apps/web/app/[locale]/watch/[platform]/[videoId]/_required-deadline.ts', 'apps/web/app/[locale]/watch/[platform]/[videoId]/_slot-deadline.ts', 'apps/web/app/api/stream/[platform]/[videoId]/snapshot/route.ts', 'apps/web/app/api/subtitles/queue/route.ts', 'apps/worker/src/lib/db.ts', 'scripts/ci'];
  const archive = execFileSync('git', ['archive', '--format=tar.gz', 'HEAD', '--', ...tracked], {
    cwd: root, maxBuffer: 3 * 1024 * 1024 + 1, timeout: 5000, killSignal: 'SIGKILL',
  });
  assert.ok(archive.length <= 3 * 1024 * 1024, 'replay source exceeds artifact budget');
  writeFileSync(path.join(output, 'replay-source.tar.gz'), archive);
  const require = createRequire(path.join(root, 'packages/db/package.json'));
  const driver = path.resolve(path.dirname(require.resolve('postgres')), '../..');
  for (const item of ['src', 'cjs', 'types', 'package.json']) cpSync(path.join(driver, item), path.join(output, 'installed-postgres', item), { recursive: true });
  console.log(`Saved bounded replay inputs (${statSync(path.join(output, 'replay-source.tar.gz')).size} source bytes).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const report = runRecoveryChecks();
  console.log(JSON.stringify(report));
  process.exitCode = report.checks.every(check => check.passed) ? 0 : 1;
  if (process.env.GITHUB_ACTIONS === 'true' && process.exitCode) {
    try { saveReplayInputs(process.cwd()); }
    catch (error) { console.error(`Replay archive failed; results.json is preserved: ${error.message}`); }
  }
}
