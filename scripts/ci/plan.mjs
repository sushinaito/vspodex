import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// An allowlist of inert documentation, not an allowlist of code. New files,
// data fixtures, SQL, workflow changes and unknown paths keep the full gate.
function isDocumentation(path) {
  return /^(?:README|AGENTS|CLAUDE)\.md$/.test(path)
    || (path.startsWith('docs/') && !path.startsWith('docs/automations/') && path.endsWith('.md'))
    || /^\.claude\/skills\/.*\.md$/.test(path);
}

function affectsPostgres(path) {
  return /^(?:packages\/|apps\/web\/lib\/|apps\/worker\/src\/lib\/chat\/|scripts\/ci\/)/.test(path)
    || /^apps\/worker\/src\/(?:lib\/(?:playlist-reconcile|websub-renewal-policy|worker-efficiency\.postgres\.integration)|cli\/(?:websub-renew|refresh-channel-playlists))[^/]*\.ts$/.test(path)
    || /^(?:apps\/worker\/src\/review\/|scripts\/db\/roles\/grok_bot_corrections_role\.sql$)/.test(path)
    || /^apps\/worker\/src\/lib\/(?:link-reverse-mentions|group-events|review-event|cursor-review)[^/]*\.ts$/.test(path)
    || path.startsWith('docs/automations/')
    || /^apps\/worker\/(?:vitest.*\.ts|tsconfig\.json|package\.json)$/.test(path)
    || /^apps\/web\/(?:vitest.*\.ts|tsconfig\.json|package\.json)$/.test(path)
    || /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig\.base\.json|\.nvmrc|\.npmrc)$/.test(path)
    || /^scripts\/ops\/(?:chat-history-compact|subtitle-payload-migrate|viewer-history-canary)/.test(path)
    || /^apps\/worker\/src\/(?:lib\/(?:poll-lease|db|quota)|cli\/poll|index)\.ts$/.test(path)
    || path === 'apps/worker/src/lib/poll-lease.postgres.integration.ts'
    || /^apps\/worker\/src\/(?:lib\/viewer-retention|cli\/prune-viewer-snapshots)/.test(path)
    || path === '.github/workflows/prune-viewer-snapshots.yml'
    || path === 'scripts/local-asr/retranslation-publish.mjs'
    || path === 'scripts/test-postgres.sh'
    || path === '.github/workflows/ci.yml'
    // Driver patches change runtime database behaviour (postgres.js is patched).
    || /^patches\//.test(path);
}

export function planChanges(paths) {
  // A manual run or unreadable diff must validate everything. An empty diff
  // is also not evidence that the change is documentation-only.
  if (!paths?.length) return { validate: true, postgres: true };
  return {
    validate: paths.some((path) => !isDocumentation(path)),
    postgres: paths.some((path) => !isDocumentation(path) && affectsPostgres(path)),
  };
}

export function changedPaths(base, run = execFileSync) {
  if (!base) return null;
  try {
    // checkout provides the PR merge commit. Compare its tree with the event's
    // base, so merged dependency changes are validated too. Disable rename
    // detection: moving code into docs must still count as a code deletion.
    run('git', ['fetch', '--no-tags', '--depth=1', 'origin', base], { stdio: 'pipe' });
    return run('git', ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD'], {
      encoding: 'utf8',
    }).split('\0').filter(Boolean);
  } catch {
    console.warn('Unable to determine changed paths; running the full CI gate.');
    return null;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const plan = planChanges(changedPaths(process.env.BASE_SHA));
  const output = Object.entries(plan).map(([key, value]) => `${key}=${value}\n`).join('');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
  console.log(plan.validate ? 'Run code validation.' : 'Documentation-only change; code validation is unnecessary.');
  console.log(plan.postgres ? 'Run PostgreSQL writer integration.' : 'No PostgreSQL writer dependencies changed.');
}
