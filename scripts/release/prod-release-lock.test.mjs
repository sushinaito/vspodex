import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./prod-release-lock.mjs', import.meta.url));
const LOCK = 'refs/tags/prod-release-lock';

const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const EMPTY_CONFIG = path.join(mkdtempSync(path.join(tmpdir(), 'release-lock-cfg-')), 'gitconfig');
writeFileSync(EMPTY_CONFIG, '');

// Never let the caller's environment redirect the CLI or the fixtures to a real
// repository: drop the remote override and every GIT_* variable, and ignore
// global/system git configuration.
function isolatedEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (k !== 'RELEASE_LOCK_REMOTE' && !k.startsWith('GIT_')) env[k] = v;
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: EMPTY_CONFIG, ...extra };
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: isolatedEnv() }).trim();
}

function run(cwd, ...args) {
  const opts = typeof args.at(-1) === 'object' ? args.pop() : {};
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', env: isolatedEnv(opts.env) });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { status: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

// A git shim for fault injection: LOSE_PUSH_ACK makes a push that the remote
// applied report failure; FAIL_LS_REMOTE makes every ls-remote fail.
function shimDir(root) {
  const dir = path.join(root, 'shim');
  mkdirSync(dir, { recursive: true });
  const shim = path.join(dir, 'git');
  // The CLI runs "git -C <root> <command> ...", so skip "-C <dir>" to find the command.
  writeFileSync(shim, `#!/bin/sh
cmd="$1"; if [ "$1" = -C ]; then cmd="$3"; fi
if [ "$cmd" = ls-remote ] && [ -n "$FAIL_LS_REMOTE" ]; then echo "fatal: unable to access remote" >&2; exit 128; fi
"${REAL_GIT}" "$@"; st=$?
if [ "$cmd" = push ] && [ -n "$LOSE_PUSH_ACK" ]; then echo "fatal: the remote end hung up unexpectedly" >&2; exit 128; fi
exit $st
`, { mode: 0o755 });
  return dir;
}

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'release-lock-'));
  const remote = path.join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote], { env: isolatedEnv() });
  const clones = ['a', 'b', 'c'].map((name) => {
    const dir = path.join(root, name);
    execFileSync('git', ['clone', '-q', remote, dir], { stdio: 'ignore', env: isolatedEnv() });
    git(dir, 'config', 'user.name', `agent-${name}`);
    git(dir, 'config', 'user.email', `${name}@example.test`);
    return dir;
  });
  const [a] = clones;
  git(a, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(a, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  for (const dir of clones.slice(1)) { git(dir, 'fetch', '-q', 'origin'); git(dir, 'checkout', '-q', 'origin/main'); }
  const remoteLock = () => git(a, 'ls-remote', 'origin', LOCK).split(/\s+/)[0] || null;
  return { root, remote, clones, remoteLock, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('acquire creates the lock once; a second agent is refused and learns the holder', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a, b] = f.clones;
  const first = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'release A');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.json.acquired, true);
  assert.equal(f.remoteLock(), first.json.oid);

  const second = run(b, 'acquire', '--candidate', 'HEAD', '--note', 'release B');
  assert.equal(second.status, 3, second.stderr);
  assert.equal(second.json.acquired, false);
  assert.equal(second.json.holder.oid, first.json.oid);
  assert.match(second.json.holder.message, /release A/);
  assert.equal(f.remoteLock(), first.json.oid);
});

test('the same clone can acquire again after releasing (no reused local tag name)', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a] = f.clones;
  const one = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'first');
  assert.equal(run(a, 'release', '--oid', one.json.oid).status, 0);
  const two = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'second');
  assert.equal(two.status, 0, two.stderr);
  assert.notEqual(two.json.oid, one.json.oid);
  assert.equal(git(a, 'tag', '--list', 'prod-release-lock*'), '', 'no local lock tags left behind');
});

test("pushing a fetched copy of the holder's tag is not an acquisition", (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a, b] = f.clones;
  const held = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'A holds');
  git(b, 'fetch', '-q', 'origin', `+${LOCK}:${LOCK}`);
  const r = run(b, 'acquire', '--candidate', 'HEAD', '--note', 'B tries');
  assert.equal(r.status, 3);
  assert.equal(r.json.holder.oid, held.json.oid);
});

test('check succeeds only for the exact lock object', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a, b] = f.clones;
  const held = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'A');
  assert.equal(run(b, 'check', '--oid', held.json.oid).status, 0);
  assert.equal(run(b, 'check', '--oid', '0'.repeat(40)).status, 3);
  run(a, 'release', '--oid', held.json.oid);
  assert.equal(run(b, 'check', '--oid', held.json.oid).status, 3);
});

test('release removes only the lock it owns', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a, b] = f.clones;
  const held = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'A');
  const wrong = run(b, 'release', '--oid', '1'.repeat(40));
  assert.equal(wrong.status, 3);
  assert.equal(f.remoteLock(), held.json.oid);
  assert.equal(run(a, 'release', '--oid', held.json.oid).status, 0);
  assert.equal(f.remoteLock(), null);
});

test('takeover needs recorded stop evidence and replaces only the observed lock', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a, b, c] = f.clones;
  const stale = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'A (stalled)');

  const noEvidence = run(b, 'takeover', '--observed', stale.json.oid, '--candidate', 'HEAD', '--note', 'B');
  assert.equal(noEvidence.status, 2);
  assert.equal(f.remoteLock(), stale.json.oid);

  const b1 = run(b, 'takeover', '--observed', stale.json.oid, '--candidate', 'HEAD', '--note', 'B',
    '--confirmed-stopped', 'owner confirmed session A closed; no pending deploy');
  assert.equal(b1.status, 0, b1.stderr);
  assert.equal(f.remoteLock(), b1.json.oid);
  assert.match(git(b, 'cat-file', '-p', b1.json.oid), new RegExp(`takeover-of=${stale.json.oid}`));

  // C evaluated the same stale lock earlier; its takeover must not delete B's lock.
  const c1 = run(c, 'takeover', '--observed', stale.json.oid, '--candidate', 'HEAD', '--note', 'C',
    '--confirmed-stopped', 'same evidence, read earlier');
  assert.equal(c1.status, 3);
  assert.equal(f.remoteLock(), b1.json.oid);

  // The stalled original owner resumes: its check and release both fail.
  assert.equal(run(a, 'check', '--oid', stale.json.oid).status, 3);
  assert.equal(run(a, 'release', '--oid', stale.json.oid).status, 3);
  assert.equal(f.remoteLock(), b1.json.oid);
});

test('worker-changed covers root build and runtime inputs and rejects unknown commits', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a] = f.clones;
  const base = git(a, 'rev-parse', 'HEAD');
  const commit = (file, body) => {
    mkdirSync(path.dirname(path.join(a, file)), { recursive: true });
    writeFileSync(path.join(a, file), body);
    git(a, 'add', '-A'); git(a, 'commit', '-q', '-m', file);
    return git(a, 'rev-parse', 'HEAD');
  };
  const webOnly = commit('apps/web/page.tsx', 'x');
  let r = run(a, 'worker-changed', '--from', base, '--to', webOnly);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.changed, false);

  for (const file of ['.nvmrc', 'tsconfig.base.json', 'pnpm-workspace.yaml', '.npmrc', 'render.yaml',
    'scripts/automation-chatgpt-review-mcp.mjs','scripts/automation-chatgpt-review-https.mjs',
    'scripts/automation-review-runtime.mjs','scripts/automation-review-output.mjs',
    'docs/automations/grok-second-pass/releases/9c0eabb4003a0224af21a7f7f2f64865709638b3461c2e0d1d1c001a8a252279/runtime-manifest.json',
    'docs/automations/grok-second-pass/chatgpt/d1-cloud/PROFILE.md',
    'docs/automations/grok-second-pass/chatgpt/d1-cloud/runtime-manifest.json',
    'packages/db/src/x.ts', 'apps/worker/src/x.ts', 'pnpm-lock.yaml', 'package.json', 'patches/p.patch']) {
    const before = git(a, 'rev-parse', 'HEAD');
    const after = commit(file, `${file}\n`);
    r = run(a, 'worker-changed', '--from', before, '--to', after);
    assert.equal(r.json.changed, true, file);
    assert.deepEqual(r.json.files, [file]);
  }
  assert.equal(run(a, 'worker-changed', '--from', 'deadbeef', '--to', 'HEAD').status, 2);
});

test('worker-changed gives the same answer from any directory in the worktree', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a] = f.clones;
  mkdirSync(path.join(a, 'apps/web'), { recursive: true });
  mkdirSync(path.join(a, 'apps/worker'), { recursive: true });
  writeFileSync(path.join(a, 'apps/web/.keep'), ''); writeFileSync(path.join(a, 'apps/worker/.keep'), '');
  git(a, 'add', '-A'); git(a, 'commit', '-q', '-m', 'dirs');
  const base = git(a, 'rev-parse', 'HEAD');
  writeFileSync(path.join(a, '.nvmrc'), '24\n'); writeFileSync(path.join(a, 'apps/worker/x.ts'), 'x');
  git(a, 'add', '-A'); git(a, 'commit', '-q', '-m', 'inputs');
  const head = git(a, 'rev-parse', 'HEAD');
  const results = ['.', 'apps/web', 'apps/worker'].map((dir) => run(path.join(a, dir), 'worker-changed', '--from', base, '--to', head));
  for (const r of results) {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.changed, true);
    assert.deepEqual(r.json.files, ['.nvmrc', 'apps/worker/x.ts']);
    assert.equal(r.json.from, base);
    assert.equal(r.json.to, head);
  }
});

test('a lost push acknowledgment is resolved from the remote, not reported as a conflict', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a] = f.clones;
  const env = { PATH: `${shimDir(f.root)}:${process.env.PATH}`, LOSE_PUSH_ACK: '1' };
  // The fault really fires: the remote applies the push, yet git reports failure.
  const probe = spawnSync(path.join(shimDir(f.root), 'git'), ['-C', a, 'push', '-q', 'origin', 'HEAD:refs/heads/probe'],
    { env: isolatedEnv({ LOSE_PUSH_ACK: '1' }) });
  assert.equal(probe.status, 128);
  assert.notEqual(git(a, 'ls-remote', 'origin', 'refs/heads/probe'), '');
  const got = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'A', { env });
  assert.equal(got.status, 0, got.stdout + got.stderr);
  assert.equal(got.json.acquired, true);
  assert.equal(f.remoteLock(), got.json.oid);
  const released = run(a, 'release', '--oid', got.json.oid, { env });
  assert.equal(released.status, 0, released.stdout + released.stderr);
  assert.equal(released.json.released, true);
  assert.equal(f.remoteLock(), null);
});

test('an unreadable outcome is exit 2 with the attempted token, and check resolves it', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a] = f.clones;
  const env = { PATH: `${shimDir(f.root)}:${process.env.PATH}`, FAIL_LS_REMOTE: '1' };
  const got = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'A', { env });
  assert.equal(got.status, 2);
  assert.equal(got.json.outcome, 'unknown');
  assert.match(got.json.attempted, /^[0-9a-f]{40}$/);
  assert.equal(f.remoteLock(), got.json.attempted);
  assert.equal(run(a, 'check', '--oid', got.json.attempted).status, 0);
});

test('a rejected push is an error (exit 2) with a diagnostic, not a conflict', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a] = f.clones;
  writeFileSync(path.join(f.remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho "denied by policy" >&2\nexit 1\n', { mode: 0o755 });
  const r = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'A');
  assert.equal(r.status, 2);
  assert.equal(r.json.outcome, 'error');
  assert.match(r.json.diagnostic, /denied by policy/);
  assert.equal(f.remoteLock(), null);
});

test('errors are JSON on stdout', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const r = run(f.clones[0], 'acquire', '--candidate', 'no-such-rev', '--note', 'A');
  assert.equal(r.status, 2);
  assert.equal(r.json.outcome, 'error');
  assert.ok(r.json.error);
});

test('show is one snapshot and inspection leaves no local refs behind', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a, b] = f.clones;
  let r = run(b, 'show');
  assert.deepEqual([r.status, r.json.held, r.json.holder], [0, false, null]);
  const held = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'A holds');
  r = run(b, 'show');
  assert.equal(r.json.held, true);
  assert.equal(r.json.holder.oid, held.json.oid);
  assert.match(r.json.holder.message, /A holds/);
  run(b, 'acquire', '--candidate', 'HEAD', '--note', 'B tries');
  assert.equal(git(b, 'for-each-ref', 'refs/release-lock', 'refs/tags'), '');
});

test('check --main also requires the remote main to be the release merge commit', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a, b] = f.clones;
  const held = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'A');
  const main = git(a, 'rev-parse', 'HEAD');
  assert.equal(run(a, 'check', '--oid', held.json.oid, '--main', main).status, 0);
  git(b, 'commit', '-q', '--allow-empty', '-m', 'moved'); git(b, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const stale = run(a, 'check', '--oid', held.json.oid, '--main', main); // a has not fetched
  assert.equal(stale.status, 3);
  assert.equal(stale.json.owned, true);
  assert.equal(stale.json.mainMatches, false);
});

test("a leaked RELEASE_LOCK_REMOTE in the parent environment cannot reach another repository", (t) => {
  const f = fixture(); t.after(f.cleanup);
  const outside = path.join(f.root, 'outside.git');
  execFileSync('git', ['init', '-q', '--bare', outside], { env: isolatedEnv() });
  const saved = process.env.RELEASE_LOCK_REMOTE;
  process.env.RELEASE_LOCK_REMOTE = outside;
  t.after(() => { if (saved === undefined) delete process.env.RELEASE_LOCK_REMOTE; else process.env.RELEASE_LOCK_REMOTE = saved; });
  assert.equal(run(f.clones[0], 'acquire', '--candidate', 'HEAD', '--note', 'A').status, 0);
  assert.equal(execFileSync('git', ['ls-remote', outside, LOCK], { encoding: 'utf8', env: isolatedEnv() }).trim(), '');
});

test('lock pushes never publish other tags, even with push.followTags set', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const [a, b] = f.clones;
  for (const [dir, tag] of [[a, 'unpublished-a'], [b, 'unpublished-b']]) {
    git(dir, 'config', 'push.followTags', 'true');
    git(dir, 'tag', '-a', tag, '-m', 'local only', 'HEAD');
  }
  const held = run(a, 'acquire', '--candidate', 'HEAD', '--note', 'A');
  assert.equal(held.status, 0, held.stdout);
  const refused = run(b, 'acquire', '--candidate', 'HEAD', '--note', 'B');
  assert.equal(refused.status, 3);
  assert.equal(run(a, 'release', '--oid', held.json.oid).status, 0);
  assert.equal(git(a, 'ls-remote', '--tags', 'origin'), '');
});
