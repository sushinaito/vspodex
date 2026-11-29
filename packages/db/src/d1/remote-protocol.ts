/** Private daemon data protocol. This is application database authority, never
 * a browser/session, reviewer, subtitle-runner or Cloudflare management token.
 */
export const D1_REMOTE_PATH = '/api/internal/d1';
export const D1_REMOTE_BYTES = 4 * 1024 * 1024;
export const D1_REMOTE_VERSION = 1;
// Diagnostics are fixed source-defined labels, never native error text.
export type RemoteDiagnosticCode = 'review_claude_settlement_denied' | 'review_claude_usage_denied' | 'external_identity_unique' | 'external_identity_blocked' | 'correction_deadline_passed' | 'correction_writer_not_owner';
const REMOTE_DIAGNOSTICS: readonly RemoteDiagnosticCode[] = ['review_claude_settlement_denied', 'review_claude_usage_denied', 'external_identity_unique', 'external_identity_blocked', 'correction_deadline_passed', 'correction_writer_not_owner'];
export const validRemoteDiagnostic = (value: unknown): value is RemoteDiagnosticCode => (REMOTE_DIAGNOSTICS as readonly unknown[]).includes(value);
const encoder = new TextEncoder();
export const byteLength = (value: string) => encoder.encode(value).byteLength;
export const validSecret = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const validNamespace = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value);
export const validId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
export function validText(value: unknown): value is string { return typeof value === 'string' && !/[\uD800-\uDFFF]/u.test(value); }
export function assertRemoteURL(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.port || url.pathname !== D1_REMOTE_PATH) throw new Error('Invalid D1 remote URL');
  return url;
}
export function assertRuntimeSQL(sql: unknown): asserts sql is string {
  if (!validText(sql) || !sql.trim() || sql.includes('\0') || byteLength(sql) > 100000) throw new Error('Invalid runtime SQL');
  let i = 0, first: string | undefined, ended = false;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (sql.startsWith('--', i)) { const n = sql.indexOf('\n', i + 2); i = n < 0 ? sql.length : n + 1; continue; }
    if (sql.startsWith('/*', i)) { const n = sql.indexOf('*/', i + 2); if (n < 0) throw new Error('Invalid runtime SQL comment'); i = n + 2; continue; }
    if (ended) throw new Error('Invalid multi-statement runtime SQL');
    if (!first) {
      const match = /^[A-Za-z]+/.exec(sql.slice(i));
      if (!match || !['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE'].includes(match[0].toUpperCase())) throw new Error('Invalid runtime SQL command');
      first = match[0]; i += first.length; continue;
    }
    if (ch === ';') { ended = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch; i++;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === close) {
          if (close !== ']' && sql[i + 1] === close) { i += 2; continue; }
          i++; closed = true; break;
        }
        i++;
      }
      if (!closed) throw new Error('Invalid runtime SQL quote');
    } else i++;
  }
  if (!first) throw new Error('Invalid runtime SQL');
}

type WireParam = string | number | null | { type: 'blob'; data: string };
function numberOK(value: number) { return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)); }
function base64(value: Uint8Array): string {
  let text = '';
  for (let i = 0; i < value.length; i += 8192) text += String.fromCharCode(...value.subarray(i, i + 8192));
  return btoa(text);
}
export function encodeParam(value: unknown): WireParam {
  if (value === null) return null;
  if (typeof value === 'number' && numberOK(value)) return value;
  if (validText(value) && byteLength(value) <= 2000000) return value;
  let binary: Uint8Array | undefined;
  if (value instanceof ArrayBuffer) binary = new Uint8Array(value);
  else if (ArrayBuffer.isView(value)) binary = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  else if (Array.isArray(value) && value.length <= 2000000 && value.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) binary = Uint8Array.from(value);
  if (binary && binary.byteLength <= 2000000) return { type: 'blob', data: base64(binary) };
  throw new Error('Invalid D1 bound value');
}
export function decodeParam(value: unknown): string | number | null | ArrayBuffer {
  if (value === null || typeof value === 'number' || typeof value === 'string') return encodeParam(value) as string | number | null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid D1 bound value');
  const blob = value as Record<string, unknown>;
  if (Object.keys(blob).sort().join(',') !== 'data,type' || blob.type !== 'blob' || typeof blob.data !== 'string' || blob.data.length > 2666668) throw new Error('Invalid D1 blob');
  let decoded: string;
  try { decoded = atob(blob.data); } catch { throw new Error('Invalid D1 blob'); }
  if (btoa(decoded) !== blob.data || decoded.length > 2000000) throw new Error('Invalid D1 blob');
  return Uint8Array.from(decoded, c => c.charCodeAt(0)).buffer;
}
export interface RemoteStatement { sql: string; params: WireParam[] }
export interface RemotePayload {
  mode: 'all' | 'run' | 'raw' | 'first' | 'batch';
  statements: RemoteStatement[];
  column?: string;
  columnNames?: boolean;
}
export function validatePayload(input: unknown): RemotePayload {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid D1 payload');
  const p = input as RemotePayload;
  if (Object.keys(p).some(k => !['mode', 'statements', 'column', 'columnNames'].includes(k))
    || !['all', 'run', 'raw', 'first', 'batch'].includes(p.mode) || !Array.isArray(p.statements) || !p.statements.length
    || p.statements.length > 100 || (p.mode !== 'batch' && p.statements.length !== 1)
    || (p.column !== undefined && (p.mode !== 'first' || !validText(p.column) || byteLength(p.column) > 1000))
    || (p.columnNames !== undefined && (p.mode !== 'raw' || typeof p.columnNames !== 'boolean'))) throw new Error('Invalid D1 payload');
  for (const s of p.statements) {
    if (!s || typeof s !== 'object' || Object.keys(s).sort().join(',') !== 'params,sql' || !Array.isArray(s.params) || s.params.length > 100) throw new Error('Invalid D1 statement');
    assertRuntimeSQL(s.sql); s.params.forEach(decodeParam);
  }
  return p;
}

/** The caller owns a fixed deadline. This race still bounds a transport or body
 * implementation that ignores AbortSignal; a late response cannot become success.
 */
export async function within<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let stop!: () => void;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { stop = () => reject(signal.reason); signal.addEventListener('abort', stop, { once: true }); })]); }
  finally { signal.removeEventListener('abort', stop); }
}
export async function readRemoteText(message: Request | Response, signal: AbortSignal): Promise<string> {
  const declared = message.headers.get('content-length');
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > D1_REMOTE_BYTES)) { void message.body?.cancel().catch(() => { }); throw new Error('D1 body exceeds limit'); }
  if (!message.body) return '';
  const reader = message.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const r = await within(reader.read(), signal); if (r.done) break;
      size += r.value.byteLength;
      if (size > D1_REMOTE_BYTES) throw new Error('D1 body exceeds limit');
      chunks.push(r.value);
    }
    const result = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
    return new TextDecoder('utf-8', { fatal: true }).decode(result);
  } catch (error) { void reader.cancel().catch(() => { }); throw error; }
  finally { reader.releaseLock(); }
}
export async function remoteMac(secret: string, target: string, namespace: string, id: string, at: string, body: string, signature?: string): Promise<string | boolean> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [signature === undefined ? 'sign' : 'verify']);
  const message = encoder.encode(['D1', '1', target, namespace, id, at, body].join('\n'));
  if (signature !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(signature)) return false;
    return crypto.subtle.verify('HMAC', key, Uint8Array.from(signature.match(/../g)!, v => parseInt(v, 16)), message);
  }
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, message)), n => n.toString(16).padStart(2, '0')).join('');
}
function scalar(value: unknown): boolean {
  return value === null || validText(value) || (typeof value === 'number' && Number.isFinite(value))
    || (Array.isArray(value) && value.every(n => Number.isInteger(n) && n >= 0 && n <= 255));
}
function row(value: unknown): boolean { return !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(scalar); }
export function validateResult(payload: RemotePayload, value: unknown): asserts value is unknown[] {
  if (!Array.isArray(value) || value.length !== payload.statements.length) throw new Error('Invalid D1 result count');
  for (const r of value) {
    if (payload.mode === 'raw') { if (!Array.isArray(r) || r.some(v => !Array.isArray(v) || !v.every(scalar))) throw new Error('Invalid D1 raw result'); }
    else if (payload.mode === 'first') { if (!(r === null || (payload.column === undefined ? row(r) : scalar(r)))) throw new Error('Invalid D1 first result'); }
    else {
      if (!r || r.success !== true || !Array.isArray(r.results) || !r.results.every(row) || !r.meta
        || !['rows_read', 'rows_written', 'changes', 'size_after'].every(k => Number.isSafeInteger(r.meta[k]) && r.meta[k] >= 0)
        || !Number.isFinite(r.meta.duration) || r.meta.duration < 0 || !Number.isFinite(r.meta.last_row_id)) throw new Error('Invalid D1 result metadata');
    }
  }
}
