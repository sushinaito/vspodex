// Local authenticated encryption only. No DB connection, upload or scheduler.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, linkSync, lstatSync, mkdirSync,
  openSync, closeSync, readSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAGIC = 'TSUKIMI-BACKUP-1 ';
export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;

export function privateDirectory(directory) {
  const created = mkdirSync(directory, { recursive: true, mode: 0o700 }) !== undefined;
  const info = lstatSync(directory);
  if (!info.isDirectory()) throw new Error('Backup directory must be a plain directory');
  if (process.platform === 'win32') {
    // Set a private ACL only on a new directory. Inspect existing permissions in place.
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $ownerSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
      $systemSid = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
      if ($env:TSUKIMI_CREATED_BACKUP_DIR -eq 'false') {
        $existing = Get-Acl -LiteralPath $env:TSUKIMI_PRIVATE_BACKUP_DIR
        $readers = $existing.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
        if ($existing.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $ownerSid -or
            @($readers | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference -notin @($ownerSid, $systemSid) }).Count) {
          throw 'Choose a dedicated, private backup directory.'
        }
        return
      }
      $acl = [System.Security.AccessControl.DirectorySecurity]::new()
      $acl.SetAccessRuleProtection($true, $false)
      foreach ($sid in @($ownerSid, $systemSid)) {
        $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
          $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
      }
      [System.IO.Directory]::SetAccessControl($env:TSUKIMI_PRIVATE_BACKUP_DIR, $acl)
    `], { stdio: 'pipe', env: { ...process.env, TSUKIMI_PRIVATE_BACKUP_DIR: directory, TSUKIMI_CREATED_BACKUP_DIR: String(created) } });
  } else if (info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw new Error('Choose a dedicated, private backup directory.');
  }
}

export function createRecoveryKey(keyFile) {
  privateDirectory(path.dirname(path.resolve(keyFile)));
  writeFileSync(keyFile, randomBytes(32), { flag: 'wx', mode: 0o600 });
}

function readKey(keyFile) {
  if (lstatSync(keyFile).isSymbolicLink()) throw new Error('Recovery key must be a regular file');
  const key = readFileSync(keyFile);
  if (key.length !== 32) throw new Error('Recovery key must contain exactly 32 bytes');
  return key;
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function prepareOutput(output) {
  const absolute = path.resolve(output);
  if (existsSync(absolute)) throw new Error('Refusing to overwrite an existing backup or restored archive');
  privateDirectory(path.dirname(absolute));
  return `${absolute}.partial-${randomUUID()}`;
}

function commitOutput(temporary, output) {
  // Same-directory hard link is atomic and fails if another process won the
  // destination name. rename() would overwrite on some supported platforms.
  linkSync(temporary, path.resolve(output));
  unlinkSync(temporary);
}

export async function sealArchive({ input, output, keyFile }) {
  const info = statSync(input);
  if (!info.isFile() || info.size < 5 || info.size > MAX_ARCHIVE_BYTES) throw new Error('Archive exceeds local size bounds');
  const prefix = Buffer.alloc(5);
  const fd = openSync(input, 'r');
  try { readSync(fd, prefix, 0, 5, 0); } finally { closeSync(fd); }
  if (prefix.toString() !== 'PGDMP') throw new Error('Expected a PostgreSQL custom-format archive');
  const key = readKey(keyFile);
  const metadata = { createdAt: new Date().toISOString(), bytes: info.size,
    sha256: await digest(input), iv: randomBytes(12).toString('base64') };
  const header = Buffer.from(`${MAGIC}${JSON.stringify(metadata)}\n`);
  const cipher = createCipheriv('aes-256-gcm', key, Buffer.from(metadata.iv, 'base64'));
  cipher.setAAD(header);
  const temporary = prepareOutput(output);
  const streamedHash = createHash('sha256');
  let bytes = 0;
  try {
    writeFileSync(temporary, header, { flag: 'wx', mode: 0o600 });
    await pipeline(createReadStream(input), new Transform({ transform(chunk, _encoding, next) {
      bytes += chunk.length;
      if (bytes > info.size) return next(new Error('Archive changed during encryption'));
      streamedHash.update(chunk); next(null, chunk);
    } }), cipher, createWriteStream(temporary, { flags: 'a' }));
    if (bytes !== info.size || streamedHash.digest('hex') !== metadata.sha256) throw new Error('Archive changed during encryption');
    writeFileSync(temporary, cipher.getAuthTag(), { flag: 'a' });
    commitOutput(temporary, output);
    return { bytes, sha256: metadata.sha256, encryptedSha256: await digest(output), createdAt: metadata.createdAt };
  } finally { key.fill(0); if (existsSync(temporary)) unlinkSync(temporary); }
}

export async function openArchive({ input, output, keyFile }) {
  const info = statSync(input);
  if (!info.isFile() || info.size > MAX_ARCHIVE_BYTES + 4096 + 16) throw new Error('Encrypted archive exceeds local size bounds');
  const fd = openSync(input, 'r');
  const prefix = Buffer.alloc(Math.min(info.size, 4096));
  const tag = Buffer.alloc(16);
  try {
    readSync(fd, prefix, 0, prefix.length, 0);
    if (info.size < 16) throw new Error('Truncated encrypted archive');
    readSync(fd, tag, 0, 16, info.size - 16);
  } finally { closeSync(fd); }
  const newline = prefix.indexOf(10);
  if (newline < 0 || !prefix.subarray(0, MAGIC.length).equals(Buffer.from(MAGIC))) throw new Error('Unknown encrypted archive format');
  const header = prefix.subarray(0, newline + 1);
  const metadata = JSON.parse(header.subarray(MAGIC.length).toString());
  if (!Number.isSafeInteger(metadata.bytes) || metadata.bytes < 5 || metadata.bytes > MAX_ARCHIVE_BYTES
    || !/^[a-f0-9]{64}$/.test(metadata.sha256) || typeof metadata.iv !== 'string'
    || Buffer.from(metadata.iv, 'base64').length !== 12
    || info.size !== header.length + metadata.bytes + 16) throw new Error('Invalid encrypted archive metadata');
  const key = readKey(keyFile);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(metadata.iv, 'base64'));
  decipher.setAAD(header); decipher.setAuthTag(tag);
  const temporary = prepareOutput(output);
  try {
    await pipeline(createReadStream(input, { start: header.length, end: info.size - 17 }), decipher,
      createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    if (await digest(temporary) !== metadata.sha256) throw new Error('Decrypted archive hash mismatch');
    commitOutput(temporary, output);
    return { bytes: metadata.bytes, sha256: metadata.sha256, createdAt: metadata.createdAt };
  } finally { key.fill(0); if (existsSync(temporary)) unlinkSync(temporary); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [operation, ...args] = process.argv.slice(2);
    const options = {};
    for (let i = 0; i < args.length; i += 2) {
      if (!['--input', '--output', '--key-file'].includes(args[i]) || !args[i + 1]) throw new Error('Expected --input, --output and --key-file paths');
      options[args[i] === '--key-file' ? 'keyFile' : args[i].slice(2)] = args[i + 1];
    }
    if (!options.keyFile) throw new Error('An explicit --key-file path is required');
    if (operation === 'init-key') { createRecoveryKey(options.keyFile); console.log('Recovery key created. Store a separate copy in your password manager; its value is never printed.'); }
    else if (['seal', 'open'].includes(operation) && options.input && options.output) {
      console.log(JSON.stringify(await (operation === 'seal' ? sealArchive : openArchive)(options)));
    } else throw new Error('Use init-key, seal or open. This tool never exports a database or overwrites files.');
  } catch { console.error('Backup operation failed. Check paths, key, archive integrity and size bounds; existing files were not overwritten.'); process.exitCode = 1; }
}
