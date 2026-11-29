import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { parseConfigFileTextToJson } = webRequire('typescript');
const wrangler = parseConfigFileTextToJson('wrangler.jsonc', readFileSync(new URL('../../apps/web/wrangler.jsonc', import.meta.url), 'utf8')).config;
const source = readFileSync(webRequire.resolve('@opennextjs/cloudflare/overrides/incremental-cache/regional-cache'), 'utf8');
// Execute the installed adapter unchanged except for its build-time imports.
// Each VM models a Worker isolate; only the zone Cache API is shared.
const executable = source.replace(/^import .*;\n/gm, '').replace('export function withRegionalCache', 'function withRegionalCache') + '\nwithRegionalCache;';

function fixture() {
  const namespaces = new Map();
  const caches = {
    async open(name) {
      if (!namespaces.has(name)) {
        const entries = new Map();
        namespaces.set(name, {
          async match(key) { return entries.get(key)?.clone(); },
          async put(key, response) { entries.set(key, response.clone()); },
          async delete(key) { return entries.delete(key); },
        });
      }
      return namespaces.get(name);
    },
  };
  function worker(namespace, buildId = 'identical-artifact') {
    const entries = new Map();
    const pending = [];
    const errors = [];
    const store = {
      name: 'separate-kv',
      async get(key) { return entries.get(key) ?? null; },
      async set(key, value) { entries.set(key, { value, lastModified: 100 }); },
      async delete(key) { entries.delete(key); },
    };
    const factory = runInNewContext(executable, {
      caches, Response, Headers,
      process: { env: { OPEN_NEXT_BUILD_ID: buildId } },
      nextVersion: '16.3.3',
      getCloudflareContext: () => ({
        env: { NEXT_REGIONAL_CACHE_NAMESPACE: namespace },
        ctx: { waitUntil: (promise) => pending.push(promise) },
      }),
      compareSemver: () => false,
      isPurgeCacheEnabled: () => false,
      debugCache: () => {},
      error: (...args) => errors.push(args.map(String).join(' ')),
      FALLBACK_BUILD_ID: 'fallback',
    });
    return {
      cache: factory(store, { mode: 'long-lived' }), entries, errors,
      async flush() { while (pending.length) await Promise.all(pending.splice(0)); },
    };
  }
  return { worker, namespaces };
}
const entry = (label) => ({ value: { label, revalidate: 60 }, lastModified: 100 });

test('both deployment environments supply distinct required regional namespaces', () => {
  const production = wrangler.vars.NEXT_REGIONAL_CACHE_NAMESPACE;
  const staging = wrangler.env.staging.vars.NEXT_REGIONAL_CACHE_NAMESPACE;
  assert.equal(typeof production, 'string');
  assert.equal(typeof staging, 'string');
  assert.match(production, /^[a-zA-Z0-9_-]{1,64}$/);
  assert.match(staging, /^[a-zA-Z0-9_-]{1,64}$/);
  assert.notEqual(production, staging);
});

test('a staging fill cannot satisfy a production read of the same build/key', async () => {
  const { worker } = fixture();
  const staging = worker('vspodex-staging');
  const production = worker('vspodex-production');
  staging.entries.set('shared-key', entry('staging'));
  production.entries.set('shared-key', entry('production'));
  assert.equal((await staging.cache.get('shared-key')).value.label, 'staging');
  await staging.flush();
  assert.equal((await production.cache.get('shared-key')).value.label, 'production');
  await production.flush();
});

test('regional writes and lazy refreshes remain in their own environment', async () => {
  const { worker } = fixture();
  const staging = worker('vspodex-staging');
  const production = worker('vspodex-production');
  await staging.cache.set('shared-key', entry('staging').value);
  await production.cache.set('shared-key', entry('production').value);
  production.entries.set('shared-key', entry('production-updated'));
  assert.equal((await production.cache.get('shared-key')).value.label, 'production');
  await production.flush();
  assert.equal((await staging.cache.get('shared-key')).value.label, 'staging');
  await staging.flush();
  assert.equal((await production.cache.get('shared-key')).value.label, 'production-updated');
  await production.flush();
});

test('deleting a staging entry preserves the production regional entry', async () => {
  const { worker } = fixture();
  const staging = worker('vspodex-staging');
  const production = worker('vspodex-production');
  await staging.cache.set('shared-key', entry('staging').value);
  await production.cache.set('shared-key', entry('production').value);
  production.entries.clear(); // A deleted regional entry could no longer refill.
  await staging.cache.delete('shared-key');
  assert.equal((await production.cache.get('shared-key'))?.value.label, 'production');
  await production.flush();
});

test('environment namespacing retains build isolation', async () => {
  const { worker } = fixture();
  const previous = worker('vspodex-production', 'previous-build');
  const current = worker('vspodex-production', 'current-build');
  await previous.cache.set('shared-key', entry('previous').value);
  current.entries.set('shared-key', entry('current'));
  assert.equal((await current.cache.get('shared-key')).value.label, 'current');
  await current.flush();
});

test('missing environment namespace cannot access a shared regional default', async () => {
  const { worker, namespaces } = fixture();
  const unconfigured = worker(undefined);
  unconfigured.entries.set('shared-key', entry('unconfigured'));
  assert.equal(await unconfigured.cache.get('shared-key'), null);
  await unconfigured.flush();
  assert.equal(namespaces.size, 0);
  assert.match(unconfigured.errors.join('\n'), /NEXT_REGIONAL_CACHE_NAMESPACE/);
});
