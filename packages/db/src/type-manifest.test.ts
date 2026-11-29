import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LEARNED_MANIFEST_LIMIT, parseTypeManifest, resetLearnedTypeManifests, typeManifestFingerprint, typeManifestLearner,
  typeManifestTarget, webTypeManifest, webTypeMap, type TypeManifest,
} from './type-manifest';
import { compactManifest, parseGeneratorArgs } from '../scripts/type-manifest-compact.mjs';

const url = 'postgresql://test:password@127.0.0.1:55485/tsukimi_pr_test';
function fixture(): TypeManifest {
  const m: TypeManifest = { format: 1, driver: 'postgres@3.4.5', target: typeManifestTarget(url),
    database: 'tsukimi_pr_test', serverVersion: 170011, fingerprint: '',
    types: [{ oid: 23, typarray: 1007 }, { oid: 25, typarray: 1009 }] };
  m.fingerprint = typeManifestFingerprint(m); return m;
}
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
describe('web type-map fail-closed configuration', () => {
  it('accepts a matching manifest and does not bind it to the password', () => {
    expect(parseTypeManifest(JSON.stringify(fixture()), url)).toEqual(fixture());
    expect(typeManifestTarget(url.replace('password', 'rotated'))).toBe(typeManifestTarget(url));
  });
  it.each(['0', '', 'true'])('keeps discovery when the switch is %s', (flag) => {
    vi.stubEnv('WEB_STATIC_TYPE_MAP_ENABLED', flag);
    vi.stubEnv('WEB_STATIC_TYPE_MAP_MANIFEST', JSON.stringify(fixture()));
    expect(webTypeManifest(url)).toBeUndefined();
  });
  it.each([
    (m: TypeManifest) => { m.types[0]!.typarray = 1016; },
    (m: TypeManifest) => { m.types.reverse(); },
    (m: TypeManifest) => { m.types.push(m.types[0]!); },
    (m: TypeManifest) => { m.types[0]!.oid = -1; },
    (m: TypeManifest) => { m.types = []; },
    (m: TypeManifest) => { m.database = 'restored'; },
    (m: TypeManifest) => { m.serverVersion++; },
    (m: TypeManifest) => { m.fingerprint = "';select pg_sleep(999)--"; },
  ])('rejects corrupted manifest configuration', (mutate) => {
    const m = fixture(); mutate(m); expect(parseTypeManifest(JSON.stringify(m), url)).toBeUndefined();
  });
  it.each([
    url.replace('127.0.0.1', 'localhost'), url.replace('55485', '55486'),
    url.replace('test:password', 'other:password'), url.replace('tsukimi_pr_test', 'other'),
    `${url}?host=other`,
  ])('falls back for a changed connection identity %s', (changed) => {
    expect(parseTypeManifest(JSON.stringify(fixture()), changed)).toBeUndefined();
  });
  it('falls back on missing or malformed JSON without revealing its contents', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('WEB_STATIC_TYPE_MAP_ENABLED', '1');
    vi.stubEnv('WEB_STATIC_TYPE_MAP_MANIFEST', 'sensitive-invalid-value');
    expect(webTypeManifest(url)).toBeUndefined();
    expect(warn.mock.calls.flat().join(' ')).not.toContain('sensitive-invalid-value');
    expect(parseTypeManifest('x'.repeat(65_537), url)).toBeUndefined();
  });

  it.each([
    (m: TypeManifest) => { m.serverVersion = 110000; },
    (m: TypeManifest) => { m.types[0]!.typarray = 0; },
    (m: TypeManifest) => { m.types = Array.from({ length: 2049 }, (_, i) => ({ oid: i + 1, typarray: i + 3000 })); },
  ])('rejects unsupported manifests even with a valid checksum', (mutate) => {
    const m = fixture(); mutate(m); m.fingerprint = typeManifestFingerprint(m);
    expect(parseTypeManifest(JSON.stringify(m), url)).toBeUndefined();
  });

  it('warns and retains discovery for URL options rather than silently claiming a hit', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('WEB_STATIC_TYPE_MAP_ENABLED', '1');
    vi.stubEnv('WEB_STATIC_TYPE_MAP_MANIFEST', JSON.stringify(fixture()));
    expect(webTypeManifest(`${url}?sslmode=require`)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[db:type-map] invalid or missing manifest; retaining discovery');
  });

  it('opts the actual web singleton in without opening a connection', async () => {
    vi.resetModules();
    vi.stubEnv('DATABASE_URL', url);
    vi.stubEnv('WEB_STATIC_TYPE_MAP_ENABLED', '1');
    vi.stubEnv('WEB_STATIC_TYPE_MAP_MANIFEST', JSON.stringify(fixture()));
    const { getDb } = await import('./index');
    const db = getDb();
    try {
      expect(db.$client.options.type_manifest).toEqual(fixture());
      expect(getDb()).toBe(db);
    } finally {
      await db.$client.end();
      vi.resetModules();
    }
  });
});

describe('compact (format 2) manifests', () => {
  const compact = (m: TypeManifest) => JSON.stringify(compactManifest(m));
  // Production-shaped: built-in types with absolute array OIDs, then user types
  // whose array OID is usually oid - 1 (the dominant pattern in the real catalogue).
  function productionShaped(): TypeManifest {
    const types: TypeManifest['types'] = [];
    for (let i = 0; i < 120; i++) types.push({ oid: 16 + i * 37, typarray: 1000 + i * 3 });
    for (let i = 0; i < 321; i++) {
      const oid = 17_000 + i * 11 + (i % 7);
      types.push({ oid, typarray: i % 13 === 0 ? oid + 1 : oid - 1 });
    }
    const m: TypeManifest = { ...fixture(), types, fingerprint: '' };
    m.fingerprint = typeManifestFingerprint(m); return m;
  }
  it('round-trips to the identical validated manifest', () => {
    expect(parseTypeManifest(compact(fixture()), url)).toEqual(fixture());
    expect(parseTypeManifest(compact(productionShaped()), url)).toEqual(productionShaped());
  });
  it('fits a production-size catalogue in a Cloudflare variable', () => {
    expect(JSON.stringify(productionShaped()).length).toBeGreaterThan(5_100);
    expect(compact(productionShaped()).length).toBeLessThan(5_100);
  });
  it('keeps a null oid (sorted last) and null array types', () => {
    const m = fixture(); m.types = [...m.types, { oid: null, typarray: 4000 }]; m.fingerprint = typeManifestFingerprint(m);
    expect(parseTypeManifest(compact(m), url)).toEqual(m);
    const n = fixture(); n.types[1]!.typarray = null; n.fingerprint = typeManifestFingerprint(n);
    expect(parseTypeManifest(compact(n), url)).toEqual(n);
  });
  it('enables the web singleton from a compact variable', () => {
    vi.stubEnv('WEB_STATIC_TYPE_MAP_ENABLED', '1');
    vi.stubEnv('WEB_STATIC_TYPE_MAP_MANIFEST', compact(fixture()));
    expect(webTypeManifest(url)).toEqual(fixture());
  });
  it.each([
    '', 'x', '17.3ed,', '17.3ed,2.3ed,', 'H.3ED,2.3ED', '17.3ed,0.3ed', '_.1,_.1', '-1.3ed,2.3ed',
    '17.3ed,2.3ee', '17.3ed;2.3ed', '17.3ed,2.3ed,1',
  ])('rejects a malformed or tampered compact list %j', (types) => {
    expect(parseTypeManifest(JSON.stringify({ ...JSON.parse(compact(fixture())), types }), url)).toBeUndefined();
  });
  it('rejects format 2 with a non-string list and keeps the identity check', () => {
    expect(parseTypeManifest(JSON.stringify({ ...fixture(), format: 2 }), url)).toBeUndefined();
    expect(parseTypeManifest(compact(fixture()), url.replace('55485', '55486'))).toBeUndefined();
  });
});

describe('generate-type-manifest.mjs arguments', () => {
  it.each([
    [['out.json'], { output: 'out.json', compact: false }],
    [['out.json', '--compact'], { output: 'out.json', compact: true }],
    [['--compact', 'out.json'], { output: 'out.json', compact: true }],
  ])('accepts %j', (args, parsed) => {
    expect(parseGeneratorArgs(args)).toEqual(parsed);
  });
  it.each([[[]], [['--compact']], [['a.json', 'b.json']], [['--compat', 'out.json']], [['']], [['--compact', '']], [['  ']]])('rejects %j', (args) => {
    expect(() => parseGeneratorArgs(args)).toThrow('Usage');
  });
  it('fails on bad arguments before opening any database connection', async () => {
    let connections = 0;
    const server = net.createServer((socket) => { connections++; socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const script = fileURLToPath(new URL('../scripts/generate-type-manifest.mjs', import.meta.url));
    const { port } = server.address() as net.AddressInfo;
    try {
      for (const args of [['--compact'], [], ['--compact', 'a.json', 'b.json'], ['--compact', '']]) {
        const stderr = await new Promise<string>((resolve) => {
          execFile(process.execPath, [script, ...args], {
            env: { ...process.env, TYPE_MANIFEST_DATABASE_URL: `postgresql://probe@127.0.0.1:${port}/probe` },
          }, (error, _stdout, err) => { expect(error).not.toBeNull(); resolve(err); });
        });
        expect(stderr).toContain('Usage');
      }
      expect(connections).toBe(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('learning the catalogue after a manifest miss', () => {
  afterEach(() => resetLearnedTypeManifests());
  const discovered = [{ oid: 25, typarray: 1009 }, { oid: null, typarray: null }, { oid: 23, typarray: 1007 }, { oid: 3614, typarray: 3643 }];

  it('orders the discovered rows as the server does and fingerprints them with the same formula', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const learned = typeManifestLearner(fixture())(discovered)!;
    expect(learned.types).toEqual([{ oid: 23, typarray: 1007 }, { oid: 25, typarray: 1009 }, { oid: 3614, typarray: 3643 }, { oid: null, typarray: null }]);
    expect(learned.fingerprint).toBe(typeManifestFingerprint(learned));
    expect(parseTypeManifest(JSON.stringify(learned), url)).toEqual(learned);
    expect({ ...learned, types: fixture().types, fingerprint: fixture().fingerprint }).toEqual(fixture());
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    [[]], [[{ oid: 0, typarray: 1007 }]], [[{ oid: 23, typarray: 1007 }, { oid: 23, typarray: 1007 }]],
    [[{ oid: null, typarray: null }, { oid: null, typarray: 1 }]], [Array.from({ length: 2049 }, (_, i) => ({ oid: i + 1, typarray: null }))],
    // Malformed rows are rejected, never normalised into SQL nulls.
    [[{}]], [[null]], [[{ oid: 23 }]], [[{ typarray: 1007 }]], [[{ oid: '23', typarray: 1007 }]], [[{ oid: 23, typarray: undefined }]],
  ])('declines rows that would not form a valid manifest', (rows) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(typeManifestLearner(fixture())(rows as Parameters<ReturnType<typeof typeManifestLearner>>[0])).toBeUndefined();
    vi.stubEnv('WEB_STATIC_TYPE_MAP_ENABLED', '1');
    vi.stubEnv('WEB_STATIC_TYPE_MAP_MANIFEST', JSON.stringify(fixture()));
    expect(webTypeManifest(url)).toEqual(fixture());
    expect(warn).not.toHaveBeenCalled();
  });

  it('hands the learned catalogue to the next web client until the configured manifest changes', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('WEB_STATIC_TYPE_MAP_ENABLED', '1');
    vi.stubEnv('WEB_STATIC_TYPE_MAP_MANIFEST', JSON.stringify(fixture()));
    const first = webTypeMap(url)!;
    expect(first.manifest).toEqual(fixture());
    const learned = first.learn(discovered)!;
    expect(webTypeMap(url)!.manifest).toEqual(learned);
    expect(webTypeManifest(url)).toEqual(learned);
    // Another connection identity never sees it.
    expect(webTypeMap(url.replace('55485', '55486'))).toBeUndefined();
    // A regenerated secret replaces the learned catalogue.
    const regenerated = fixture(); regenerated.types = [{ oid: 23, typarray: 1007 }]; regenerated.fingerprint = typeManifestFingerprint(regenerated);
    vi.stubEnv('WEB_STATIC_TYPE_MAP_MANIFEST', JSON.stringify(regenerated));
    expect(webTypeMap(url)!.manifest).toEqual(regenerated);
    // Disabling the switch disables learning too.
    vi.stubEnv('WEB_STATIC_TYPE_MAP_ENABLED', '0');
    expect(webTypeMap(url)).toBeUndefined();
  });

  it('keeps at most a few learned catalogues across secret generations, least recently used first', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('WEB_STATIC_TYPE_MAP_ENABLED', '1');
    const generation = (n: number) => {
      const m = fixture(); m.types = [{ oid: 23, typarray: 1007 }, { oid: 1000 + n, typarray: null }]; m.fingerprint = typeManifestFingerprint(m);
      return m;
    };
    const learnFor = (m: TypeManifest) => { vi.stubEnv('WEB_STATIC_TYPE_MAP_MANIFEST', JSON.stringify(m)); return webTypeMap(url)!.learn(discovered)!; };
    const generations = Array.from({ length: LEARNED_MANIFEST_LIMIT + 2 }, (_, i) => generation(i));
    const lateLearner = typeManifestLearner(generations[0]!); // an old generation's client still in flight
    for (const m of generations) learnFor(m);
    const recalled = (m: TypeManifest) => { vi.stubEnv('WEB_STATIC_TYPE_MAP_MANIFEST', JSON.stringify(m)); return webTypeMap(url)!.manifest.fingerprint !== m.fingerprint; };
    expect(generations.map(recalled)).toEqual([false, false, true, true, true, true]);
    // Recalling refreshes recency; a late insert from an old generation still respects the bound.
    recalled(generations[2]!);
    lateLearner(discovered);
    expect(generations.map(recalled)).toEqual([true, false, true, false, true, true]);
  });

  it('warns once per newly learned catalogue, not per connection', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const learn = typeManifestLearner(fixture());
    learn(discovered); learn(discovered); learn([...discovered].reverse());
    expect(warn).toHaveBeenCalledTimes(1);
    learn(discovered.slice(0, 2));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('ships the same manifest code in the ESM, CommonJS and Workers builds of the patched driver', () => {
    // The CommonJS entry is <root>/cjs/src/index.js; the package does not export package.json.
    const root = path.resolve(path.dirname(createRequire(import.meta.url).resolve('postgres')), '..', '..');
    const section = (file: string) => {
      const source = readFileSync(path.join(root, file), 'utf8');
      const start = source.indexOf('async function fetchArrayTypes');
      return source.slice(start, source.indexOf('function addArrayType', start));
    };
    const esm = section('src/connection.js');
    expect(esm).toContain('options.type_manifest_learn(');
    expect(section('cjs/src/connection.js')).toBe(esm);
    expect(section('cf/src/connection.js')).toBe(esm);
    for (const file of ['src/index.js', 'cjs/src/index.js', 'cf/src/index.js']) {
      expect(readFileSync(path.join(root, file), 'utf8')).toContain("type_manifest_learn: typeof o.type_manifest_learn === 'function'");
    }
  });
});
