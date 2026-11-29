import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

// This adapter module imports build-time virtual files. Execute its actual
// standalone predicate without those imports, then compare to pinned Next.
// Since @opennextjs/aws 4.1.11 the predicate calls helpers defined above it
// (`getCompiledRegExp`, `matchHasValue`, `getHostname`), so the slice starts
// at the first of them. 4.1.4 needed patches/@opennextjs__aws@4.1.4.patch for
// these semantics; 4.1.11 ships them upstream.
const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const adapterRequire = createRequire(webRequire.resolve('@opennextjs/cloudflare'));
const source = readFileSync(adapterRequire.resolve('@opennextjs/aws/core/routing/matcher.js'), 'utf8');
const start = source.indexOf('const compiledRegExps = ');
const end = source.indexOf('\nfunction checkHas(', start);
assert.ok(start >= 0 && end > start, 'Review predicate extraction when the pinned adapter changes');
const predicate = source.slice(start, end).replace(/^export function /gm, 'function ');
const routeHasMatcher = runInNewContext(predicate + '\nrouteHasMatcher;');
const { matchHas } = webRequire('next/dist/shared/lib/router/utils/prepare-destination.js');

for (const [label, query, value] of [
  ['absent query', {}, undefined], ['empty query', { page: '' }, undefined],
  ['scalar query', { page: '2' }, undefined], ['duplicate query', { page: ['2', ''] }, undefined],
  ['absent exact value', {}, '3d'], ['exact value', { page: '3d' }, '3d'],
  ['value must not be a substring', { page: '13days' }, '3d'],
  ['last duplicate exact value', { page: ['7d', '3d'] }, '3d'],
  ['earlier duplicate does not match', { page: ['3d', '7d'] }, '3d'],
]) {
  test(`OpenNext has/missing agrees with Next: ${label}`, () => {
    const condition = { type: 'query', key: 'page', ...(value ? { value } : {}) };
    const req = { headers: {}, cookies: {} };
    const actual = Boolean(routeHasMatcher(req.headers, req.cookies, query)(condition));
    assert.equal(actual, matchHas(req, query, [condition], []) !== false);
    assert.equal(!actual, matchHas(req, query, [], [condition]) !== false);
  });
}
