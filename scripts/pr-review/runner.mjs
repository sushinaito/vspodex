import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertPassingResult, classify, keyFor, MAX_REQUEST_BYTES, openLedger, review, VERSION } from './core.mjs';

const REPO = 'sushinaito/vspodex';
export const STATE_DIR = join(homedir(), '.local/state/tsukimi-pr-review');
const run = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
const gitAt = directory => (...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], directory);
const gh = (...args) => run('gh', args);
const api = (path, fields) => JSON.parse(gh('api', `repos/${REPO}/${path}`, ...(fields ? ['--method', 'POST', ...Object.entries(fields).flatMap(([k, v]) => ['-f', `${k}=${v}`])] : [])));

export function buildPacket(directory, metadata) {
  const git = gitAt(directory);
  const packet = { ...metadata, files: [], context: [], incomplete: false, diff: '', instructions: '' };
  try {
    // No checkout, install, hooks, source execution, or working-tree reads.
    // Comparing against merge-base avoids attributing intervening base edits.
    const ancestor = git('merge-base', metadata.base, metadata.head).trim();
    // A head-only packet cannot establish the result of integrating a newer
    // base. Escalate instead of running merge drivers from untrusted attrs.
    if (ancestor !== metadata.base) throw Error('Branch must include the current target base');
    const trees = new Map();
    for (const ref of [ancestor, metadata.head]) {
      const entries = new Map(git('ls-tree', '-r', '-z', ref).split('\0').filter(Boolean).map(row => {
        const [header, path] = row.split('\t'); return [path, header.split(' ')[0]];
      }));
      trees.set(ref, entries);
    }
    const read = (ref, path) => {
      if (!trees.get(ref).has(path)) return '';
      if (!['100644', '100755'].includes(trees.get(ref).get(path))) throw Error('Unsupported object');
      const value = git('show', `${ref}:${path}`);
      if (value.includes('\0') || Buffer.byteLength(value) > MAX_REQUEST_BYTES) throw Error('Unsupported or oversized source');
      return value;
    };
    const paths = git('diff', '--no-renames', '--name-only', '-z', ancestor, metadata.head).split('\0').filter(Boolean);
    if (!paths.length || paths.length > 20) throw Error('Changed file limit');
    for (const path of paths) packet.files.push({ path, before: read(ancestor, path), after: read(metadata.head, path) });
    packet.diff = git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', ancestor, metadata.head);
    // Read policy from the target branch, never from the proposed change.
    if (!trees.get(ancestor).has('AGENTS.md')) throw Error('Missing target policy');
    packet.instructions = read(ancestor, 'AGENTS.md');
    if (trees.get(ancestor).has('REVIEW.md')) packet.instructions += '\n\n' + read(ancestor, 'REVIEW.md');
    const seen = new Set(paths);
    const queue = [...packet.files];
    for (const file of queue) {
      for (const [source, ref] of [[file.before, ancestor], [file.after, metadata.head]]) {
        for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g)) {
          const specifier = match[1];
          if (/\.css$/i.test(specifier)) { packet.incomplete = true; continue; }
          if (['react', 'react/jsx-runtime', 'clsx', 'tailwind-merge', 'lucide-react'].includes(specifier)) continue;
          if (!specifier.startsWith('.') && !specifier.startsWith('@/')) { packet.incomplete = true; continue; }
          const stem = specifier.startsWith('@/') ? 'apps/web/' + specifier.slice(2) : posix.normalize(posix.join(posix.dirname(file.path), specifier));
          const candidates = [stem, ...['.ts', '.tsx', '.js', '.jsx', '/index.ts', '/index.tsx'].map(x => stem + x)];
          const found = candidates.find(p => trees.get(ref).has(p));
          if (!found || found.startsWith('../') || found.includes('.env')) { packet.incomplete = true; continue; }
          if (seen.has(found)) continue;
          if (seen.size >= 20) throw Error('Dependency context limit');
          seen.add(found);
          const context = { path: found, before: read(ancestor, found), after: read(metadata.head, found) };
          packet.context.push(context); queue.push(context);
        }
      }
    }
  } catch {
    packet.incomplete = true;
  }
  return packet;
}

export function readKey(path) {
  if (statSync(path).mode & 0o077) throw Error('API key file must have mode 600');
  const values = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = line.match(/^\s*(?:export\s+)?(ANTHROPIC_API_KEY|CLAUDE_API_KEY)\s*=\s*(.*?)\s*$/);
    if (match) values[match[1]] = match[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  const key = values.ANTHROPIC_API_KEY || values.CLAUDE_API_KEY;
  if (!key || !/^[A-Za-z0-9_-]+$/.test(key)) throw Error('No valid Anthropic API key in local file');
  return key;
}

export async function callAnthropic(body, key, fetchImpl = fetch) {
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized) > MAX_REQUEST_BYTES || body.model !== 'claude-sonnet-5-5' || body.max_tokens !== 4096 || body.tools) throw Error('Invalid bounded provider request');
  const response = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120000),
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': key }, body: serialized,
  });
  if (!response.ok) throw Error(`Anthropic HTTP ${response.status}; reservation retained`);
  const reader = response.body.getReader(); let bytes = 0; const chunks = [];
  while (true) {
    const { value, done } = await reader.read(); if (done) break;
    bytes += value.length;
    if (bytes > 131072) { await reader.cancel(); throw Error('Provider response exceeded bound'); }
    chunks.push(Buffer.from(value));
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (data.stop_reason !== 'end_turn' || !data.model?.startsWith(body.model) || !Array.isArray(data.content)) throw Error('Incomplete provider answer');
  const usage = data.usage;
  if (!usage || !Number.isSafeInteger(usage.input_tokens) || usage.input_tokens < 0 || usage.input_tokens > 81920 || !Number.isSafeInteger(usage.output_tokens) || usage.output_tokens < 0 || usage.output_tokens > 4096 || usage.cache_creation_input_tokens || usage.cache_read_input_tokens) throw Error('Unexpected provider usage; stop and inspect pricing/bounds');
  const answer = JSON.parse(data.content.filter(x => x.type === 'text').map(x => x.text).join(''));
  return { answer, usage, estimatedUsd: (usage.input_tokens * 2 + usage.output_tokens * 10) / 1e6 };
}

const ready = (result, now = Date.now()) => !result || (result.deferred && now >= result.retryAfter);

export async function processPacket(packet, ledger, { call, current, publish, now = Date.now }) {
  const previous = ledger.get(packet);
  if (!ready(previous, now())) return previous;
  let result;
  const route = classify(packet);
  if (route.lane === 'pro') result = { state: 'pending', reason: route.reason, lane: 'pro' };
  else if (route.lane === 'exempt') result = { state: 'success', reason: route.reason, lane: 'exempt' };
  else if (ledger.attempted(packet)) result = { state: 'error', reason: 'Previous attempt has unknown outcome; reservation retained', lane: 'routine' };
  else {
    try {
      ledger.reserve(packet);
      result = { ...await review(packet, call), lane: 'routine' };
      if (result.answer.needsPro) result.lane = 'pro';
    } catch (error) {
      // Do not log provider bodies, credentials, arbitrary exception text or
      // subprocess stderr. A rejected reservation also leaves the gate closed.
      result = { state: 'error', reason: 'Review failed or budget/revision cap reached; inspect local evidence', lane: 'routine' };
      if (!ledger.attempted(packet) && /^(Daily|Monthly) review budget exhausted$/.test(error.message)) {
        result = { ...result, reason: error.message, deferred: true, retryAfter: (Math.floor(now() / 86400000) + 1) * 86400000 };
      } else if (!ledger.attempted(packet) && error.message === 'Review revision cap: Pro required') {
        result = { state: 'pending', lane: 'pro', reason: error.message };
      }
    }
  }
  const latest = await current();
  if (latest.head !== packet.head || latest.base !== packet.base || latest.closed) {
    result = { ...result, state: 'stale', reason: 'Head/base changed or PR closed during review' };
    delete result.deferred;
    delete result.retryAfter;
  }
  result = { ...result, version: VERSION, head: packet.head, base: packet.base, number: packet.number, at: new Date(now()).toISOString() };
  ledger.record(packet, result);
  if (result.state !== 'stale') {
    // Publication is attempted once. Unknown write outcomes are not retried
    // blindly; an operator can inspect GitHub and the retained local evidence.
    if (!(previous?.deferred && result.deferred)) await publish(result);
    ledger.record(packet, { ...result, published: true });
  }
  return result;
}

export function metadata(pr, targetBase) {
  if (!/^[a-f0-9]{40}$/.test(targetBase || '')) throw Error('Live target base required');
  return { number: pr.number, head: pr.head.sha, base: targetBase, author: pr.user.login, fork: pr.head.repo?.full_name !== REPO, closed: pr.state !== 'open' || pr.base.ref !== 'staging' || pr.draft === true, intent: `${pr.title}\n${pr.body || ''}` };
}

const liveBase = () => api('git/ref/heads/staging').object.sha;
const currentMetadata = number => metadata(api(`pulls/${number}`), liveBase());

function publish(packet, result) {
  const description = result.state === 'success' ? (result.lane === 'exempt' ? 'Review exempt; CI and release gates still apply' : 'Routine review passed; CI and release gates still apply') : result.state === 'pending' ? 'GPT-6 Pro required; see review policy' : 'Review incomplete or verified P0/P1 finding';
  // Pro uses the existing review evidence gate. Do not add a second pending
  // status that would require an unsafe synthetic Pro approval to clear.
  if (result.lane !== 'pro') api(`statuses/${packet.head}`, { state: result.state, context: 'lightweight-review', description });
  const findings = result.answer?.findings || [];
  const body = [
    `<!-- lightweight-review:${keyFor(packet)} -->`,
    `Review: **${result.state.toUpperCase()}** (${result.lane}).`,
    `Head: \`${packet.head}\`. Base: \`${packet.base}\`.`,
    result.answer?.reason || result.reason,
    ...findings.map(f => `- P${f.priority} — \`${f.path}:${f.line}\`: ${f.title}\n  ${f.evidence}\n  Fix: ${f.fix}`),
    'This review does not replace CI, local validation, hosted staging, or release locks. All staging merges must hold the shared release lock; recheck this exact head/base with `node scripts/pr-review/runner.mjs verify --pr NUMBER --lock-oid OID` (or complete the Pro/manual-exemption gate). See AGENTS.md.',
  ].join('\n\n').slice(0,18000);
  api(`issues/${packet.number}/comments`, { body });
}

export async function main(argv = process.argv.slice(2)) {
  const command = argv[0] || 'scan';
  const rootArg = argv.indexOf('--repo-dir');
  const directory = rootArg >= 0 ? resolve(argv[rootArg + 1]) : resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const ledger = openLedger(STATE_DIR, { initialize: command === 'init' });
  try {
    if (command === 'init' || command === 'status') { console.log(JSON.stringify(ledger.status())); return; }
    const prArg = argv.indexOf('--pr');
    const number = prArg === -1 ? null : Number(argv[prArg + 1]);
    if (prArg !== -1 && (!Number.isSafeInteger(number) || number < 1)) throw Error('Invalid PR number');
    if (command === 'verify') {
      if (!number) throw Error('verify needs --pr NUMBER');
      const lockArg = argv.indexOf('--lock-oid');
      const expectedLock = lockArg < 0 ? undefined : argv[lockArg + 1];
      const remoteLock = gitAt(directory)('ls-remote', 'origin', 'refs/tags/prod-release-lock').trim().split(/\s+/)[0];
      const p = currentMetadata(number);
      const result = ledger.get(p);
      assertPassingResult(result, p, expectedLock, remoteLock);
      console.log(JSON.stringify(result)); return;
    }
    if (!['scan', 'inspect'].includes(command)) throw Error('Use init, status, inspect --pr NUMBER, scan, or verify --pr NUMBER');
    const prs = number ? [{ number }] : JSON.parse(gh('pr', 'list', '--repo', REPO, '--base', 'staging', '--state', 'open', '--limit', '21', '--json', 'number,headRefOid,isDraft'));
    if (prs.length > 20) throw Error('More than 20 open PRs; review queue needs an operator');
    const targetBase = liveBase();
    for (const item of prs.sort((a, b) => a.number - b.number)) {
      if (item.isDraft) continue;
      if (!number && !ready(ledger.get({ number: item.number, head: item.headRefOid, base: targetBase }))) continue;
      const pr = api(`pulls/${item.number}`);
      if (pr.base.ref !== 'staging' || pr.state !== 'open' || pr.draft) continue;
      const p = metadata(pr, targetBase);
      if (!ready(ledger.get(p)) && command !== 'inspect') continue;
      const git = gitAt(directory);
      git('fetch', '--no-tags', 'origin', 'staging', `refs/pull/${p.number}/head`);
      const packet = buildPacket(directory, p);
      if (command === 'inspect') { console.log(JSON.stringify({ number: p.number, head: p.head, base: p.base, ...classify(packet), contextBytes: Buffer.byteLength(JSON.stringify(packet)) }, null, 2)); return; }
      let key;
      const usage = [];
      const result = await processPacket(packet, ledger, {
        call: async body => {
          key ||= readKey(join(STATE_DIR, 'api.env'));
          const answer = await callAnthropic(body, key); usage.push({ usage: answer.usage, estimatedUsd: answer.estimatedUsd }); return answer.answer;
        },
        current: async () => currentMetadata(p.number),
        publish: async result => publish(packet, result),
      });
      ledger.record(packet, { ...ledger.get(packet), usage });
      console.log(JSON.stringify({ number: p.number, state: result.state, lane: result.lane, ...ledger.status() }));
      return; // One new PR revision per invocation; launchd runs every 10 min.
    }
    console.log('No unreviewed PR revisions.');
  } finally { ledger.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error('PR review stopped. Inspect local ledger, configuration and GitHub; no automatic budget reset or paid retry.'); process.exitCode = 1; });
}
