#!/usr/bin/env node
// Production release lock and worker-input check (AGENTS.md → Production promotion).
//
// The lock is the annotated tag refs/tags/prod-release-lock on the shared remote.
// Every write is a compare-and-swap push (--force-with-lease with an explicit
// expected value), so creation succeeds only if the lock is absent, and
// replacement or deletion succeeds only for the exact tag object the caller
// observed or owns. Each attempt creates a fresh tag object under a unique
// temporary ref that is always removed; inspection fetches into a unique
// scratch ref (never refs/tags), also always removed.
//
// Every write's outcome is read back from the remote, whatever git push
// reported, so a lost acknowledgment cannot turn an applied write into a
// refusal. Exit codes (stdout is always exactly one JSON object):
//   0  done: acquired / owned / released / snapshot / diff
//   3  refused: the lock is held by someone else, not yours, or main moved
//   2  error or unknown outcome: read `outcome`, `attempted`, `diagnostic`;
//      resolve an unknown acquisition with `check --oid <attempted>`
//
//   show
//   acquire  --candidate <rev> --note <text>
//   check    --oid <lock oid> [--main <release merge sha>]
//   release  --oid <lock oid>
//   takeover --observed <oid> --candidate <rev> --note <text> --confirmed-stopped <evidence>
//   worker-changed --from <live worker sha> --to <release sha>
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

export const LOCK_REF = 'refs/tags/prod-release-lock';
const MAIN_REF = 'refs/heads/main';

// Everything the Render worker build or runtime reads outside its own source:
// the root workspace/install config, the shared TypeScript base, the Node
// version file and the Render blueprint. Extend this list when a new input
// appears; an omission makes a real change look like "unchanged".
export const WORKER_INPUTS = [
  'apps/worker', 'packages', 'patches',
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.nvmrc',
  'tsconfig.base.json', 'render.yaml',
  'scripts/automation-chatgpt-review-mcp.mjs', 'scripts/automation-chatgpt-review-https.mjs',
  'scripts/automation-review-runtime.mjs', 'scripts/automation-review-output.mjs',
  'docs/automations/grok-second-pass/releases',
  'docs/automations/grok-second-pass/chatgpt/d1-cloud',
];

class CliError extends Error {
  constructor(message, fields = {}) { super(message); this.fields = fields; }
}

const remote = () => process.env.RELEASE_LOCK_REMOTE || 'origin';
const unique = () => `${Date.now()}-${randomBytes(4).toString('hex')}`;
let ROOT = null;

function git(args, { allowFail = false } = {}) {
  try {
    const out = execFileSync('git', ROOT ? ['-C', ROOT, ...args] : args,
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, out: out.trim() };
  } catch (error) {
    const out = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim();
    if (!allowFail) throw new CliError(`git ${args[0]} failed`, { diagnostic: out });
    return { ok: false, out };
  }
}

function remoteRef(ref) {
  const line = git(['ls-remote', remote(), ref]).out;
  return line ? line.split(/\s+/)[0] : null;
}

// One coherent view of the holder: the oid is whatever the fetch actually
// brought into a private scratch ref, so it always matches the message.
function holderSnapshot() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const scratch = `refs/release-lock/observed-${unique()}`;
    try {
      const fetched = git(['fetch', '-q', '--no-tags', remote(), `+${LOCK_REF}:${scratch}`], { allowFail: true });
      if (!fetched.ok) {
        if (remoteRef(LOCK_REF) === null) return null; // released meanwhile
        continue; // replaced meanwhile: read again
      }
      const oid = git(['rev-parse', scratch]).out;
      const body = git(['cat-file', '-p', oid]).out;
      return { oid, message: body.split('\n\n').slice(1).join('\n\n').trim() };
    } finally {
      git(['update-ref', '-d', scratch], { allowFail: true });
    }
  }
  throw new CliError('the lock kept changing while it was being read; retry show');
}

function newLockObject(candidate, lines) {
  const commit = git(['rev-parse', '--verify', `${candidate}^{commit}`]).out;
  const name = `prod-release-lock-attempt-${unique()}`;
  try {
    git(['tag', '-a', name, '-m', lines.join('\n'), commit]);
    return git(['rev-parse', `refs/tags/${name}`]).out;
  } finally {
    git(['tag', '-d', name], { allowFail: true });
  }
}

// Compare-and-swap push of `want` (an object id, or null to delete) onto the
// lock, requiring the remote to hold `expect` (an oid, or null for absent).
// The result comes from reading the remote afterwards, not from push's exit.
// --no-follow-tags keeps a caller's push.followTags from publishing other tags.
function casPush(want, expect) {
  const push = git(['push', '--porcelain', '--no-follow-tags', `--force-with-lease=${LOCK_REF}:${expect ?? ''}`,
    remote(), `${want ?? ''}:${LOCK_REF}`], { allowFail: true });
  let now;
  try { now = remoteRef(LOCK_REF); } catch (error) {
    return { outcome: 'unknown', attempted: want, expected: expect, diagnostic: error.fields?.diagnostic ?? push.out };
  }
  if (now === want) return { outcome: 'applied', remote: now };
  if (now === expect) return { outcome: 'error', attempted: want, expected: expect, remote: now, diagnostic: push.out };
  return { outcome: 'conflict', attempted: want, expected: expect, remote: now, diagnostic: push.out };
}

const CODE = { applied: 0, conflict: 3, error: 2, unknown: 2 };

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) throw new CliError(`bad argument ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1];
    i += 1;
  }
  return out;
}

function need(opts, ...keys) {
  for (const key of keys) if (!opts[key] || !String(opts[key]).trim()) throw new CliError(`--${key} is required`);
}

function identity(note, extra = []) {
  const who = git(['config', 'user.email'], { allowFail: true }).out || 'unknown';
  return [`prod-release-lock ${note}`, '', `holder=${who}`, `host=${process.env.HOSTNAME || ''}`,
    `worktree=${path.basename(ROOT)}`, `at=${new Date().toISOString()}`, ...extra];
}

function writeResult(result, fields) {
  if (result.outcome === 'conflict') return [3, { ...fields, ...result, holder: holderSnapshot() }];
  return [CODE[result.outcome], { ...fields, ...result }];
}

export function main(argv) {
  const [command, ...rest] = argv;
  const opts = args(rest);
  ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  switch (command) {
    case 'show': {
      const holder = holderSnapshot();
      return [0, { held: holder !== null, holder }];
    }
    case 'acquire': {
      need(opts, 'candidate', 'note');
      const oid = newLockObject(opts.candidate, identity(opts.note, [`candidate=${opts.candidate}`]));
      const r = casPush(oid, null);
      return writeResult(r, { acquired: r.outcome === 'applied', oid: r.outcome === 'applied' ? oid : undefined });
    }
    case 'check': {
      need(opts, 'oid');
      const current = remoteRef(LOCK_REF);
      const owned = current === opts.oid;
      const out = { owned, current };
      if (opts.main !== undefined) {
        out.remoteMain = remoteRef(MAIN_REF);
        out.mainMatches = out.remoteMain === git(['rev-parse', '--verify', `${opts.main}^{commit}`]).out;
      }
      return [owned && out.mainMatches !== false ? 0 : 3, out];
    }
    case 'release': {
      need(opts, 'oid');
      const r = casPush(null, opts.oid);
      return writeResult(r, { released: r.outcome === 'applied' });
    }
    case 'takeover': {
      need(opts, 'observed', 'candidate', 'note', 'confirmed-stopped');
      const oid = newLockObject(opts.candidate, identity(opts.note, [
        `candidate=${opts.candidate}`, `takeover-of=${opts.observed}`, `confirmed-stopped=${opts['confirmed-stopped']}`]));
      const r = casPush(oid, opts.observed);
      return writeResult(r, { acquired: r.outcome === 'applied', oid: r.outcome === 'applied' ? oid : undefined, takeoverOf: opts.observed });
    }
    case 'worker-changed': {
      need(opts, 'from', 'to');
      const from = git(['rev-parse', '--verify', `${opts.from}^{commit}`]).out;
      const to = git(['rev-parse', '--verify', `${opts.to}^{commit}`]).out;
      // Pathspecs are relative to ROOT because every git call runs with -C ROOT.
      const files = git(['diff', '--name-only', from, to, '--', ...WORKER_INPUTS]).out;
      const list = files ? files.split('\n') : [];
      return [0, { changed: list.length > 0, files: list, from, to, inputs: WORKER_INPUTS }];
    }
    default:
      throw new CliError('usage: prod-release-lock.mjs show|acquire|check|release|takeover|worker-changed [--flags]');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [code, result] = main(process.argv.slice(2));
    console.log(JSON.stringify(result));
    process.exitCode = code;
  } catch (error) {
    const fields = error instanceof CliError ? error.fields : { diagnostic: String(error.stderr || '').trim() };
    console.log(JSON.stringify({ outcome: 'error', error: error.message, ...fields }));
    process.exitCode = 2;
  }
}
