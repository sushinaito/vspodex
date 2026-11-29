// On-demand, metadata-only capture. Never reads app env files or runs in builds.
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import postgres from 'postgres';
import { compactManifest, parseGeneratorArgs } from './type-manifest-compact.mjs';

const connectionString = process.env.TYPE_MANIFEST_DATABASE_URL;
// Validated before any database work; --compact writes format 2 for hosts with
// small variable limits (Cloudflare Workers).
const { output, compact } = parseGeneratorArgs(process.argv.slice(2));
if (!connectionString) throw new Error('Set TYPE_MANIFEST_DATABASE_URL and pass an output file.');
const url = new URL(connectionString);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.search || url.hash) {
  throw new Error('An explicit PostgreSQL URL without options is required.');
}
// max_pipeline 0 mirrors createDb(): one statement in flight per connection (see packages/db/src/index.ts).
const client = postgres(connectionString, { max: 1, prepare: false, fetch_types: false, connect_timeout: 5, max_pipeline: 0 });
try {
  const [row] = await client.begin('read only', async (tx) => {
    await tx`SET LOCAL statement_timeout = '5s'`;
    return tx`WITH catalog AS (
      SELECT b.oid, b.typarray FROM pg_catalog.pg_type a
      LEFT JOIN pg_catalog.pg_type b ON b.oid = a.typelem
      WHERE a.typcategory = 'A' GROUP BY b.oid, b.typarray ORDER BY b.oid
      LIMIT 2049
    ) SELECT current_database() AS database, current_setting('server_version_num')::int AS version,
      jsonb_agg(jsonb_build_object('oid', oid::int8, 'typarray', typarray::int8) ORDER BY oid) AS types
      FROM catalog`;
  });
  if (!row || row.version < 120000) throw new Error('Validated type manifests require PostgreSQL 12 or later.');
  if (row.types.length > 2048) throw new Error('Catalogue exceeds the bounded manifest size.');
  const manifest = {
    format: 1, driver: 'postgres@3.4.5',
    target: createHash('sha256').update(JSON.stringify([url.hostname, url.port || '5432',
      decodeURIComponent(url.username), decodeURIComponent(url.pathname.slice(1))])).digest('hex'),
    database: row.database, serverVersion: row.version,
    fingerprint: createHash('md5').update(`${row.database}\n${row.version}\n${row.types
      .map(({ oid, typarray }) => `${oid ?? 'null'}:${typarray ?? 'null'}`).join(',')}`).digest('hex'),
    types: row.types,
  };
  const body = JSON.stringify(compact ? compactManifest(manifest) : manifest);
  await writeFile(output, body, { mode: 0o600, flag: 'wx' });
  console.log(`Captured ${manifest.types.length} array mappings (${body.length} bytes, format ${compact ? 2 : 1}); no application rows read.`);
} finally {
  await client.end({ timeout: 5 });
}
