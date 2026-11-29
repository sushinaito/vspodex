import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { changedPaths, planChanges } from './plan.mjs';

test('manual runs and missing or empty diffs keep every check', () => {
  for (const paths of [null, undefined, []]) {
    assert.deepEqual(planChanges(paths), { validate: true, postgres: true });
  }
});

test('only inert documentation may skip code validation', () => {
  assert.deepEqual(planChanges(['README.md', 'AGENTS.md', 'CLAUDE.md',
    'docs/agent-context/INDEX.md', '.claude/skills/tsubaki-ops/SKILL.md']),
  { validate: false, postgres: false });
  for (const path of ['docs/fixture.sql', 'docs/external-streamer-review/pending.tsv',
    'apps/web/app/content.md', 'scripts/release/smoke.test.mjs',
    '.github/workflows/poll.yml', 'new-package/source.ts']) {
    assert.equal(planChanges(['README.md', path]).validate, true, path);
  }
});

test('SQL writer dependencies include lockfiles, shared packages and the base Vitest config', () => {
  for (const path of ['pnpm-lock.yaml', 'package.json', 'pnpm-workspace.yaml',
    '.nvmrc', '.npmrc', 'tsconfig.base.json', 'apps/web/package.json',
    'apps/web/tsconfig.json', 'apps/web/vitest.config.ts', 'apps/web/vitest.postgres.config.ts',
    'apps/web/lib/actions/playlists/shared.ts', 'apps/web/lib/listening-history/queries.ts',
    'apps/web/lib/db/undefined-table.ts', 'packages/platform/src/types.ts',
    'apps/worker/src/lib/link-reverse-mentions.ts', 'apps/worker/src/lib/group-events.ts',
    'apps/worker/src/lib/review-event.postgres.integration.ts', 'apps/worker/src/lib/playlist-reconcile.ts', 'apps/worker/src/cli/websub-renew.ts', 'apps/worker/src/lib/chat/persistence.ts', 'apps/worker/vitest.postgres.config.ts',
    'packages/db/migrations/0060_test.sql', 'scripts/test-postgres.sh', 'apps/worker/src/cli/poll.ts', 'apps/worker/src/lib/poll-lease.ts', 'apps/worker/src/lib/db.ts', 'apps/worker/src/lib/quota.ts', 'apps/worker/src/index.ts',
    'apps/worker/src/lib/viewer-retention.ts', 'apps/worker/src/cli/prune-viewer-snapshots.ts', '.github/workflows/prune-viewer-snapshots.yml',
    'apps/worker/src/lib/poll-lease.postgres.integration.ts',
    'scripts/ops/subtitle-payload-migrate.mjs', 'scripts/local-asr/retranslation-publish.mjs',
    'scripts/ops/chat-history-compact.mjs', 'scripts/ops/chat-history-compact.postgres.integration.mjs', 'scripts/ops/viewer-history-canary.mjs',
    'scripts/ci/plan.mjs', '.github/workflows/ci.yml', 'patches/postgres@3.4.5.patch',
    'apps/worker/src/review/store.ts', 'scripts/db/roles/grok_bot_corrections_role.sql',
    'apps/worker/src/lib/cursor-review-drain.ts', 'apps/worker/src/lib/cursor-review.postgres.integration.ts',
    'docs/automations/grok-second-pass/batch-mode.sql', 'docs/automations/claude-reviewer-v1.md',
    'docs/automations/grok-second-pass/d1/SWEEP.md']) {
    assert.deepEqual(planChanges([path]), { validate: true, postgres: true }, path);
  }
});

test('UI and worker changes keep the code gate without starting unrelated PostgreSQL', () => {
  for (const path of ['apps/web/components/clip-card.tsx', 'apps/worker/src/lib/poll-capacity.ts']) {
    assert.deepEqual(planChanges([path]), { validate: true, postgres: false });
  }
});

test('a real Git rename into documentation still exposes the code deletion', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'tsukimi-ci-diff-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
  git('init');
  git('config', 'user.name', 'CI fixture');
  git('config', 'user.email', 'ci@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'diff.renames', 'true');
  mkdirSync(path.join(cwd, 'apps/web'), { recursive: true });
  mkdirSync(path.join(cwd, 'docs'));
  writeFileSync(path.join(cwd, 'apps/web/removed.ts'), 'export const value = 1;\n');
  git('add', '.');
  git('commit', '-m', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  git('mv', 'apps/web/removed.ts', 'docs/renamed.md');
  const unusualName = process.platform === 'win32' ? 'docs/with space.md' : 'docs/with\nnewline.md';
  writeFileSync(path.join(cwd, unusualName), 'A filename is not a line.');
  git('add', '.');
  git('commit', '-m', 'move source to docs');
  const paths = changedPaths(base, (command, args, options) => {
    // The base object already exists locally; exercise the actual diff without
    // using a remote. Failure-to-fetch behavior is covered separately below.
    if (args[0] === 'fetch') return '';
    return execFileSync(command, args, { ...options, cwd });
  });
  assert.deepEqual(paths, ['apps/web/removed.ts', 'docs/renamed.md', unusualName]);
  assert.equal(planChanges(paths).validate, true);
});

test('failed fetches and diffs run every check instead of reporting a false green', () => {
  for (const failOn of ['fetch', 'diff']) {
    const paths = changedPaths('base-sha', (_command, args) => {
      if (args[0] === failOn) throw new Error('unavailable');
      return '';
    });
    assert.deepEqual(planChanges(paths), { validate: true, postgres: true });
  }
  assert.equal(changedPaths('', () => assert.fail('manual runs need no diff')), null);
});
