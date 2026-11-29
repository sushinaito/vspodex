import { createHash } from 'node:crypto';

export interface TypeManifest {
  format: 1;
  driver: 'postgres@3.4.5';
  target: string;
  database: string;
  serverVersion: number;
  fingerprint: string;
  types: { oid: number | null; typarray: number | null }[];
}

/** Passwords are excluded; changing endpoint, role, port or DB disables reuse. */
export function typeManifestTarget(connectionString: string): string {
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.search || url.hash) {
    throw new Error('Type manifests require an explicit PostgreSQL URL without options.');
  }
  return createHash('sha256').update(JSON.stringify([
    url.hostname, url.port || '5432', decodeURIComponent(url.username),
    decodeURIComponent(url.pathname.slice(1)),
  ])).digest('hex');
}

/** Must match the patched driver's single-statement catalogue fingerprint. */
export function typeManifestFingerprint(manifest: Pick<TypeManifest, 'database' | 'serverVersion' | 'types'>): string {
  return createHash('md5').update(`${manifest.database}\n${manifest.serverVersion}\n${manifest.types
    .map(({ oid, typarray }) => `${oid ?? 'null'}:${typarray ?? 'null'}`).join(',')}`).digest('hex');
}

const COMPACT_PAIR = /^(_|[0-9a-z]{1,7})\.(_|-?[0-9a-z]{1,7})$/;

/**
 * Decode format 2's `types` string (packages/db/scripts/type-manifest-compact.mjs):
 * comma-separated `<oid - previous oid>.<typarray - oid>` pairs in base 36, with
 * `_` for null (a null oid counts as zero for its typarray). Cloudflare limits
 * each variable to 5.1 KB, which the ~14 KB format 1 JSON exceeds. Every
 * structural check and the fingerprint still run on the decoded list.
 */
function decodeCompactTypes(encoded: unknown): TypeManifest['types'] | undefined {
  if (typeof encoded !== 'string' || encoded === '') return undefined;
  let previous = 0;
  const types: TypeManifest['types'] = [];
  for (const pair of encoded.split(',')) {
    const match = COMPACT_PAIR.exec(pair);
    if (!match) return undefined;
    const oid = match[1] === '_' ? null : previous + parseInt(match[1]!, 36);
    if (oid !== null) previous = oid;
    types.push({ oid, typarray: match[2] === '_' ? null : (oid ?? 0) + parseInt(match[2]!, 36) });
  }
  return types;
}

export function parseTypeManifest(raw: string, connectionString: string): TypeManifest | undefined {
  try {
    if (raw.length > 65_536) return undefined;
    let m = JSON.parse(raw) as TypeManifest;
    if ((m as { format?: unknown } | null)?.format === 2) {
      const types = decodeCompactTypes((m as { types?: unknown }).types);
      if (!types) return undefined;
      m = { ...m, format: 1, types };
    }
    if (!m || m.target !== typeManifestTarget(connectionString) || !validManifest(m)) return undefined;
    return m;
  } catch {
    return undefined;
  }
}

/** Every structural check, and the fingerprint, apart from the target. */
function validManifest(m: TypeManifest): boolean {
  return validStructure(m) && m.fingerprint === typeManifestFingerprint(m);
}

/** Every structural check apart from the target and the fingerprint's value. */
function validStructure(m: TypeManifest): boolean {
  if (m.format !== 1 || m.driver !== 'postgres@3.4.5'
    || typeof m.database !== 'string' || m.database.length > 63
    || !Number.isSafeInteger(m.serverVersion) || m.serverVersion < 120000
    || !Array.isArray(m.types) || m.types.length === 0 || m.types.length > 2048
    || typeof m.fingerprint !== 'string' || !/^[a-f0-9]{32}$/.test(m.fingerprint)) return false;
  const oid = (value: unknown) => value === null
    || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 4294967295);
  let previous = -1;
  for (const row of m.types) {
    if (!row || !oid(row.oid) || !oid(row.typarray)) return false;
    const order = row.oid ?? Infinity;
    if (order <= previous) return false;
    previous = order;
  }
  return true;
}

type TypeRow = TypeManifest['types'][number];

/**
 * Catalogues learned after a mismatch, keyed by the configured manifest they
 * replace. Module state: per Workers isolate, or per Node process. Cloudflare
 * can keep an isolate across a secret change, so superseded generations are
 * evicted least-recently-used beyond a small bound.
 */
const learnedManifests = new Map<string, TypeManifest>();
export const LEARNED_MANIFEST_LIMIT = 4;
const learnedKey = (m: TypeManifest) => `${m.target}\n${m.fingerprint}`;

function rememberLearned(key: string, manifest: TypeManifest): void {
  learnedManifests.delete(key);
  learnedManifests.set(key, manifest);
  while (learnedManifests.size > LEARNED_MANIFEST_LIMIT) {
    learnedManifests.delete(learnedManifests.keys().next().value!);
  }
}

function recallLearned(key: string): TypeManifest | undefined {
  const manifest = learnedManifests.get(key);
  if (manifest) rememberLearned(key, manifest);
  return manifest;
}

/** A discovered row exactly as the driver returns it: both fields present. */
function discoveredRow(row: unknown): row is TypeRow {
  return typeof row === 'object' && row !== null && 'oid' in row && 'typarray' in row
    && (row.oid === null || typeof row.oid === 'number')
    && (row.typarray === null || typeof row.typarray === 'number');
}

/**
 * A catalogue change (any new table, enum or domain) makes the configured
 * manifest miss, and the patched driver then discovers the catalogue on that
 * socket. This turns those discovered rows into a manifest for the same
 * database and server version — the fingerprint formula the driver's
 * validation query recomputes — so later sockets validate against it instead
 * of repeating discovery until the secret is regenerated. Clients created
 * before a learn completes, and checks already in flight, can still discover;
 * clients created afterwards in the same isolate start from the learned
 * catalogue. A server upgrade keeps missing (its version is not in the rows)
 * and simply keeps discovering.
 */
export function typeManifestLearner(base: TypeManifest): (types: TypeRow[]) => TypeManifest | undefined {
  return (types) => {
    if (!Array.isArray(types) || !types.every(discoveredRow)) return undefined;
    const sorted = types
      .map(({ oid, typarray }) => ({ oid, typarray }))
      .sort((a, b) => (a.oid ?? Infinity) - (b.oid ?? Infinity));
    const learned: TypeManifest = { ...base, types: sorted, fingerprint: '' };
    // Computed once: the fingerprint is correct by construction, so only the
    // structure needs checking.
    learned.fingerprint = typeManifestFingerprint(learned);
    if (!validStructure(learned)) return undefined;
    const key = learnedKey(base);
    if (learnedManifests.get(key)?.fingerprint !== learned.fingerprint) {
      console.warn('[db:type-map] catalog changed; validating against the discovered catalogue');
    }
    rememberLearned(key, learned);
    return learned;
  };
}

/** Test hook: forget every learned catalogue. */
export function resetLearnedTypeManifests(): void {
  learnedManifests.clear();
}

/**
 * Only getDb's web clients opt in. Worker/CLI createDb calls do not. Returns
 * the configured manifest, or the catalogue learned since it last missed, and
 * the learner for the next miss.
 */
export function webTypeMap(connectionString: string):
  { manifest: TypeManifest; learn: (types: TypeRow[]) => TypeManifest | undefined } | undefined {
  if (process.env.WEB_STATIC_TYPE_MAP_ENABLED !== '1') return undefined;
  const manifest = parseTypeManifest(process.env.WEB_STATIC_TYPE_MAP_MANIFEST ?? '', connectionString);
  if (!manifest) {
    console.warn('[db:type-map] invalid or missing manifest; retaining discovery');
    return undefined;
  }
  return { manifest: recallLearned(learnedKey(manifest)) ?? manifest, learn: typeManifestLearner(manifest) };
}

export function webTypeManifest(connectionString: string): TypeManifest | undefined {
  return webTypeMap(connectionString)?.manifest;
}
