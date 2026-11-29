import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Workers Issues and source-mapped stack traces are configured only here: a
// dashboard toggle is switched off again by the next `wrangler deploy`, so a
// dropped key silently stops server-side error detection (the Cloudflare build
// sends nothing to Sentry). Resolve the file with Wrangler itself so staging is
// checked under Wrangler's real environment inheritance, not a hand-rolled one.
const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { unstable_readConfig } = webRequire('wrangler');
const configPath = fileURLToPath(new URL('../../apps/web/wrangler.jsonc', import.meta.url));

// Wrangler falls back to CLOUDFLARE_ENV when `env` is undefined; '' selects the
// top-level (production) config regardless of the caller's shell.
const workers = [
  { label: 'production', env: '', name: 'vspodex-web' },
  { label: 'staging', env: 'staging', name: 'vspodex-web-staging' },
];

for (const { label, env, name } of workers) {
  test(`${label} Worker records Issues with source-mapped stack traces`, () => {
    const config = unstable_readConfig({ config: configPath, env });
    assert.equal(config.name, name);
    assert.equal(config.observability?.enabled, true);
    assert.equal(config.observability?.issues?.enabled, true);
    assert.equal(config.upload_source_maps, true);
  });
}
