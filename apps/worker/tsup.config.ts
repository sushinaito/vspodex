import { defineConfig } from 'tsup';
import { execFileSync } from 'node:child_process';
let buildSha: string | null = null;
let buildDirty: boolean | null = null;
try { buildSha = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(); } catch { /* unknown source */ }
try { buildDirty = Boolean(execFileSync('git',['status','--porcelain','--untracked-files=no'],{encoding:'utf8'}).trim()); } catch { /* unknown source */ }

// Bundle the workspace packages (@tsukimi/db, @tsukimi/platform) into the
// worker dist instead of leaving them as external imports — those packages
// publish raw .ts source (main: "./src/index.ts"), so a `node dist/index.js`
// startup would fail with ERR_UNKNOWN_FILE_EXTENSION when it tries to load
// them. tsup ships the .ts contents through its own transform pipeline as
// part of building this bundle.
//
// External: 'postgres' and 'drizzle-orm' stay external — they're real npm
// packages that ship JS, no point re-bundling them.
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'node20',
  clean: true,
  dts: false,
  noExternal: [/^@tsukimi\//],
  define: { __WORKER_BUILD_SHA__:JSON.stringify(buildSha),__WORKER_BUILD_TIME__:JSON.stringify(new Date().toISOString()),__WORKER_BUILD_DIRTY__:JSON.stringify(buildDirty) },
});
