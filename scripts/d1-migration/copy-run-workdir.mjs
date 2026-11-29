/**
 * Private work directory for the full-copy operator tool.
 *
 * Everything the copy produces (source pages, manifests, ledgers, verification
 * results) can contain application rows, so the directory is owner-only, lives
 * outside every git worktree, and no artifact is ever replaced. This module has
 * no database or network access and never reads environment files.
 */
import {createHash} from 'node:crypto';
import {
  appendFileSync, chmodSync, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeSync,
} from 'node:fs';
import {dirname, isAbsolute, join, parse, resolve, sep} from 'node:path';
import {copyCanonical} from './copy-manifest.mjs';

/** A refusal or failure whose text is safe to print: static words, counts, hashes and catalog names only. */
export class CopyRunError extends Error {
  constructor(reason, fields = {}, {status = 'refused', cause, privateDetail = null} = {}) {
    super(reason, cause ? {cause} : undefined);
    this.name = 'CopyRunError';
    this.reason = reason;
    this.fields = fields;
    this.status = status;
    // Row-derived detail (for example a primary key). Written to the private work directory only.
    this.privateDetail = privateDetail;
  }
}

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const hashOf = value => sha256(copyCanonical(value));
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const MARKER = 'workdir.json';
const LOCK = 'LOCK';

function existingAncestor(path) {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

/** True when `path` (which may not exist yet) sits inside a git checkout or linked worktree. */
export function insideGitWorktree(path) {
  const anchor = existingAncestor(path);
  let current = join(realpathSync(anchor), path.slice(anchor.length));
  const root = parse(current).root;
  for (;;) {
    if (existsSync(join(current, '.git'))) return true;
    if (current === root) return false;
    current = dirname(current);
  }
}

function assertPrivateDirectory(path, label = 'work directory') {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new CopyRunError(label + ' is not a plain directory');
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new CopyRunError(label + ' is owned by another user');
  if ((stat.mode & 0o777) !== 0o700) throw new CopyRunError(label + ' must have mode 0700');
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/**
 * Open (or, with `create`, initialise) the private work directory.
 * `lock: true` takes the single-writer lock; read-only callers leave it alone.
 */
export function openWorkDir(input, {create = false, lock = true, identity = {}} = {}) {
  if (typeof input !== 'string' || !input || !isAbsolute(input) || input.includes('\0')) throw new CopyRunError('work directory must be an absolute path', {}, {status: 'usage'});
  const requested = resolve(input);
  if (insideGitWorktree(requested)) throw new CopyRunError('work directory must be outside every git worktree');
  if (!existsSync(requested)) {
    if (!create) throw new CopyRunError('work directory does not exist; run plan first');
    if (!existsSync(dirname(requested))) throw new CopyRunError('parent of the work directory does not exist');
    mkdirSync(requested, {mode: 0o700});
    chmodSync(requested, 0o700);
  }
  assertPrivateDirectory(requested);
  const root = realpathSync(requested);
  if (insideGitWorktree(root)) throw new CopyRunError('work directory must be outside every git worktree');

  const full = rel => {
    if (typeof rel !== 'string' || !rel) throw new CopyRunError('invalid artifact path');
    const parts = rel.split('/');
    if (parts.some(part => !SAFE_SEGMENT.test(part) || part === '.' || part === '..')) throw new CopyRunError('invalid artifact path');
    const target = join(root, ...parts);
    if (!target.startsWith(root + sep)) throw new CopyRunError('invalid artifact path');
    return target;
  };
  const ensureDir = rel => {
    let current = root;
    for (const part of rel.split('/')) {
      current = join(current, part);
      if (!existsSync(current)) { mkdirSync(current, {mode: 0o700}); chmodSync(current, 0o700); }
      else assertPrivateDirectory(current, 'work directory subdirectory');
    }
  };
  const exists = rel => existsSync(full(rel));
  /** Exclusive create with mode 0600. An existing artifact is a refusal, never a replacement. */
  const writeNew = (rel, value) => {
    const target = full(rel);
    if (rel.includes('/')) ensureDir(rel.slice(0, rel.lastIndexOf('/')));
    const body = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value) + '\n');
    let fd;
    try { fd = openSync(target, 'wx', 0o600); }
    catch (error) {
      if (error?.code === 'EEXIST') throw new CopyRunError('artifact already exists; nothing is overwritten', {artifact: rel});
      throw new CopyRunError('artifact could not be created', {artifact: rel}, {status: 'failed', cause: error});
    }
    try {
      let offset = 0;
      while (offset < body.length) offset += writeSync(fd, body, offset, body.length - offset);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    chmodSync(target, 0o600);
    return {artifact: rel, bytes: body.length, sha256: sha256(body)};
  };
  const readBytes = (rel, maxBytes = 64 * 1024 * 1024) => {
    const target = full(rel);
    let fd;
    try { fd = openSync(target, 'r'); }
    catch (error) { throw new CopyRunError('artifact is missing', {artifact: rel}, {cause: error}); }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes) throw new CopyRunError('artifact exceeds its size bound', {artifact: rel});
      if ((stat.mode & 0o077) !== 0) throw new CopyRunError('artifact is readable by other users', {artifact: rel});
      return readFileSync(fd);
    } finally { closeSync(fd); }
  };
  const readJson = (rel, maxBytes) => {
    const body = readBytes(rel, maxBytes);
    let text;
    try { text = new TextDecoder('utf-8', {fatal: true}).decode(body); }
    catch { throw new CopyRunError('artifact is not valid UTF-8', {artifact: rel}); }
    try { return JSON.parse(text); }
    catch { throw new CopyRunError('artifact is not valid JSON', {artifact: rel}); }
  };
  const list = rel => (exists(rel) ? readdirSync(full(rel)).sort() : []);

  /**
   * Lines of a JSON-lines artifact, read in bounded chunks: memory does not grow
   * with the file. A final line without its newline is damage, not data.
   */
  const lines = function* (rel) {
    const target = full(rel);
    let fd;
    try { fd = openSync(target, 'r'); }
    catch (error) { throw new CopyRunError('artifact is missing', {artifact: rel}, {cause: error}); }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new CopyRunError('artifact is not a private file', {artifact: rel});
      const buffer = Buffer.alloc(1024 * 1024), decoder = new TextDecoder('utf-8', {fatal: true});
      let pending = Buffer.alloc(0);
      for (;;) {
        const n = readSync(fd, buffer, 0, buffer.length, null);
        if (!n) break;
        pending = pending.length ? Buffer.concat([pending, buffer.subarray(0, n)]) : Buffer.from(buffer.subarray(0, n));
        let start = 0;
        for (let end = pending.indexOf(10, start); end >= 0; end = pending.indexOf(10, start)) {
          let text;
          try { text = decoder.decode(pending.subarray(start, end)); } catch { throw new CopyRunError('artifact is not valid UTF-8', {artifact: rel}); }
          yield text;
          start = end + 1;
        }
        pending = pending.subarray(start);
        if (pending.length > 16 * 1024 * 1024) throw new CopyRunError('artifact line exceeds its size bound', {artifact: rel});
      }
      if (pending.length) throw new CopyRunError('artifact ends with an incomplete line', {artifact: rel});
    } finally { closeSync(fd); }
  };
  /** Append-only, hash-chained JSON lines, streamed. A damaged or edited ledger refuses every later command. */
  const scanLedger = function* (name) {
    const rel = 'ledger/' + name + '.jsonl';
    if (!exists(rel)) return;
    let previous = null, index = 0;
    try {
      for (const line of lines(rel)) {
        let entry;
        try { entry = JSON.parse(line); } catch { throw new CopyRunError('ledger is damaged; inspect it before any further call', {ledger: name}); }
        const {hash, ...core} = entry;
        if (core.seq !== index || core.prev !== previous || hash !== hashOf(core)) throw new CopyRunError('ledger hash chain mismatch; inspect it before any further call', {ledger: name});
        previous = hash; index++;
        yield entry;
      }
    } catch (error) {
      if (error instanceof CopyRunError && /incomplete line|UTF-8/.test(error.reason)) throw new CopyRunError('ledger is damaged; inspect it before any further call', {ledger: name});
      throw error;
    }
  };
  const readLedger = name => [...scanLedger(name)];
  /** An exclusively created file written in appended pieces (for a streamed index). */
  const createAppend = rel => {
    const target = full(rel);
    if (rel.includes('/')) ensureDir(rel.slice(0, rel.lastIndexOf('/')));
    let fd;
    try { fd = openSync(target, 'wx', 0o600); }
    catch (error) {
      if (error?.code === 'EEXIST') throw new CopyRunError('artifact already exists; nothing is overwritten', {artifact: rel});
      throw new CopyRunError('artifact could not be created', {artifact: rel}, {status: 'failed', cause: error});
    }
    const hasher = createHash('sha256');
    let bytes = 0;
    return {
      write(text) { const body = Buffer.from(text); let offset = 0; while (offset < body.length) offset += writeSync(fd, body, offset, body.length - offset); hasher.update(body); bytes += body.length; },
      close() { fsyncSync(fd); closeSync(fd); chmodSync(target, 0o600); return {artifact: rel, bytes, sha256: hasher.digest('hex')}; },
      abort() { try { closeSync(fd); } catch { /* already closed */ } },
    };
  };
  /** Move a finished directory into place; an existing destination is a refusal. */
  const renameNew = (from, to) => {
    const source = full(from), destination = full(to);
    if (to.includes('/')) ensureDir(to.slice(0, to.lastIndexOf('/')));
    if (existsSync(destination)) throw new CopyRunError('artifact already exists; nothing is overwritten', {artifact: to});
    renameSync(source, destination);
  };
  /** sha256 of a file, read in bounded chunks. */
  const fileSha256 = rel => {
    const hasher = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024), fd = openSync(full(rel), 'r');
    try { for (let n = readSync(fd, buffer, 0, buffer.length, null); n; n = readSync(fd, buffer, 0, buffer.length, null)) hasher.update(buffer.subarray(0, n)); }
    finally { closeSync(fd); }
    return hasher.digest('hex');
  };
  const tails = new Map();
  const appendLedger = (name, fields) => {
    if (!tails.has(name)) {
      let seq = 0, prev = null;
      for (const entry of scanLedger(name)) { seq++; prev = entry.hash; }
      tails.set(name, {seq, prev});
    }
    const tail = tails.get(name), rel = 'ledger/' + name + '.jsonl';
    ensureDir('ledger');
    const core = {...fields, seq: tail.seq, prev: tail.prev, at: new Date().toISOString()};
    const entry = {...core, hash: hashOf(core)};
    const target = full(rel), fd = openSync(target, 'a', 0o600);
    try { appendFileSync(fd, JSON.stringify(entry) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
    chmodSync(target, 0o600);
    tails.set(name, {seq: tail.seq + 1, prev: entry.hash});
    return entry;
  };

  let locked = false;
  const release = () => {
    if (!locked) return;
    locked = false;
    try { unlinkSync(join(root, LOCK)); } catch { /* already gone */ }
  };
  if (lock) {
    const target = join(root, LOCK);
    for (let attempt = 0; ; attempt++) {
      try {
        const fd = openSync(target, 'wx', 0o600);
        try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
        locked = true;
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST' || attempt > 0) throw new CopyRunError('work directory is locked by another run');
        const owner = Number(readFileSync(target, 'utf8'));
        if (Number.isSafeInteger(owner) && owner > 0 && alive(owner)) throw new CopyRunError('work directory is locked by another run');
        unlinkSync(target);
      }
    }
  }

  const workDir = {root, full, exists, ensureDir, writeNew, readBytes, readJson, list, lines, scanLedger, readLedger, appendLedger, createAppend, fileSha256, renameNew, release};
  try {
    if (!exists(MARKER)) {
      const others = readdirSync(root).filter(name => name !== LOCK);
      if (!create || others.length) throw new CopyRunError(create ? 'directory is not empty and is not a copy-run work directory' : 'directory is not a copy-run work directory; run plan first');
      writeNew(MARKER, {version: 1, tool: 'copy-run', createdAt: new Date().toISOString(), ...identity});
    }
    workDir.identity = readJson(MARKER, 65536);
    if (workDir.identity?.version !== 1 || workDir.identity.tool !== 'copy-run') throw new CopyRunError('directory is not a copy-run work directory');
  } catch (error) { release(); throw error; }
  return workDir;
}

/** Next free `<prefix>-NNNN` name in a directory of numbered artifacts. */
export function nextNumbered(workDir, dir, prefix) {
  const used = workDir.list(dir).map(name => new RegExp('^' + prefix + '-(\\d{4})\\.json$').exec(name)?.[1]).filter(Boolean).map(Number);
  const next = (used.length ? Math.max(...used) : 0) + 1;
  if (next > 9999) throw new CopyRunError('too many numbered artifacts', {directory: dir});
  return prefix + '-' + String(next).padStart(4, '0');
}
