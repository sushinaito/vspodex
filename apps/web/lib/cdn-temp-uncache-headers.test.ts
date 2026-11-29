import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_getResponseFromNextConfig } from 'next/experimental/testing/server';
import type { Header } from 'next/dist/lib/load-custom-routes';
import {
  TEMP_UNCACHE_CDN_CACHE_CONTROL,
  TEMP_UNCACHE_CDN_EXCLUDED_SOURCES,
  TEMP_UNCACHE_CDN_ROUTES,
  TEMP_UNCACHE_CHAT_SHELL_CACHE_CONTROL,
  buildTempUncacheCdnHeaders,
} from './cdn-temp-uncache-headers.mjs';

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const AUDITED_SERVER_FILES = [
  'app/layout.tsx',
  'app/[locale]/layout.tsx',
  'app/[locale]/page.tsx',
  'app/[locale]/loading.tsx',
  'app/[locale]/feed/page.tsx',
  'app/[locale]/channels/page.tsx',
  'app/[locale]/channels/loading.tsx',
  'app/[locale]/channels/chat/[[...slug]]/page.tsx',
  'app/[locale]/channel/[slug]/page.tsx',
  'app/[locale]/channel/[slug]/loading.tsx',
  'app/[locale]/channel/[slug]/playlists/page.tsx',
  'app/[locale]/streams/[[...status]]/page.tsx',
  'app/[locale]/streams/[[...status]]/loading.tsx',
  'app/[locale]/category/page.tsx',
  'app/[locale]/subtitles/page.tsx',
  'app/[locale]/subtitles/loading.tsx',
  'app/[locale]/songs/[id]/page.tsx',
  'app/[locale]/events/page.tsx',
];

/** Modules that *define* the forbidden APIs. Importing `tFor` from
 *  `i18n-server` is fine; calling `getRequestLocale` / `cookies` is not. */
const SKIP_API_DEFINITIONS = new Set([
  join(webRoot, 'lib/i18n-server.ts'),
  join(webRoot, 'lib/auth/session.ts'),
]);

const FORBIDDEN_CALL = /\b(?:getSession|getRequestLocale|cookies|headers)\s*\(/;
const NEXT_HEADERS_IMPORT = /from\s+['"]next\/headers['"]/;
const FROM_SPEC = /\bfrom\s+['"]([^'"]+)['"]/g;

const NEXT_CONFIG = readFileSync(join(webRoot, 'next.config.mjs'), 'utf8');

function sourceWithoutComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function isClientModule(src: string): boolean {
  return /^\s*['"]use client['"]/.test(src);
}

function resolveImport(fromAbs: string, spec: string): string | null {
  if (!(spec.startsWith('@/') || spec.startsWith('.'))) return null;
  const base = spec.startsWith('@/')
    ? join(webRoot, spec.slice(2))
    : join(dirname(fromAbs), spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      const ext = extname(candidate);
      if (ext === '.ts' || ext === '.tsx' || ext === '.mjs') return candidate;
    }
  }
  return null;
}

function collectServerGraph(entryRel: string): string[] {
  const files: string[] = [];
  const queue = [join(webRoot, entryRel)];
  const seen = new Set<string>();

  while (queue.length > 0) {
    const abs = queue.pop();
    if (!abs || seen.has(abs)) continue;
    seen.add(abs);
    if (SKIP_API_DEFINITIONS.has(abs)) continue;
    if (!existsSync(abs)) continue;

    const raw = readFileSync(abs, 'utf8');
    // Entry files are always scanned (a `loading.tsx` may be a client
    // island). Imports of other client modules stop there.
    const isEntry = abs === join(webRoot, entryRel);
    if (!isEntry && isClientModule(raw)) continue;

    files.push(abs);
    const code = sourceWithoutComments(raw);
    for (const match of code.matchAll(FROM_SPEC)) {
      const resolved = resolveImport(abs, match[1] ?? '');
      if (resolved) queue.push(resolved);
    }
  }

  return files;
}

describe('buildTempUncacheCdnHeaders', () => {
  const rules = buildTempUncacheCdnHeaders();

  it('covers the audited public families and no account/watch/clips/music paths', () => {
    const sources = rules.map((r) => r.source);
    expect(sources).toEqual(TEMP_UNCACHE_CDN_ROUTES.map((r) => r.source));
    for (const excluded of TEMP_UNCACHE_CDN_EXCLUDED_SOURCES) {
      expect(sources).not.toContain(excluded);
    }
  });

  it('does not require the auth cookie to be missing (signed-in shares the object)', () => {
    for (const rule of rules) {
      const cookieKeys = rule.missing
        .filter((m) => m.type === 'cookie')
        .map((m) => m.key);
      expect(
        cookieKeys.filter((k) => k.includes('auth-token') || k.startsWith('sb-')),
        rule.source,
      ).toEqual([]);
    }
  });

  it.each(['', '/en', '/ja', '/zh-Hant', '/zh-Hans'])('executes pinned Next cache matching for %s browse URLs', async (prefix) => {
    for (const [path, cached] of [
      ['/streams', true], ['/streams?range=3d', true], ['/streams?range=7d', false],
      ['/streams?game=apex', false], ['/streams?range=3d&page=2', false],
      ['/streams?range=3d&game=&game=apex', false],
      ['/streams/live', true], ['/streams/live?member=a&member=b', false],
      ['/streams/upcoming', true], ['/streams/upcoming?page=2', false],
      ['/streams/upcoming?page=&page=2', false], ['/streams/upcoming?page=2&page=', false],
      ['/streams/upcoming?cursor=old', false],
    ] as const) {
      for (const headers of [{}, { cookie: 'sb-test-auth-token=session', rsc: '1' }]) {
        const response = await unstable_getResponseFromNextConfig({
          url: `https://example.test${prefix}${path}`, headers,
          nextConfig: { headers: async () => rules as Header[] },
        });
        expect(response.headers.get('Vercel-CDN-Cache-Control'), `${prefix}${path}`)
          .toBe(cached ? TEMP_UNCACHE_CDN_CACHE_CONTROL : null);
      }
    }
  });

  it.each(['', '/en', '/ja', '/zh-Hant', '/zh-Hans'])('shares the news & events page through the CDN for %s', async (prefix) => {
    for (const [path, cached] of [['/events', true], ['/events?kind=merch', true], ['/events/unknown', false]] as const) {
      const response = await unstable_getResponseFromNextConfig({
        url: `https://example.test${prefix}${path}`, headers: { cookie: 'sb-test-auth-token=session' },
        nextConfig: { headers: async () => rules as Header[] },
      });
      expect(response.headers.get('Vercel-CDN-Cache-Control'), `${prefix}${path}`).toBe(cached ? TEMP_UNCACHE_CDN_CACHE_CONTROL : null);
    }
  });

  it('omits the retired CR Cup campaign routes from TEMP_UNCACHE_CDN_ROUTES', () => {
    expect(rules.some((r) => r.source.includes('cr-cup-apex-11'))).toBe(false);
  });

  it('does not emit Vary: Cookie', () => {
    for (const rule of rules) {
      expect(rule.headers.some((h) => h.key.toLowerCase() === 'vary')).toBe(false);
    }
  });

  it('keeps filter-twin missing guards and the default 60s CDN TTL', () => {
    const home = rules.find((r) => r.source === '/');
    expect(home?.missing).toEqual([
      { type: 'query', key: 'branch' },
      { type: 'query', key: 'game' },
      { type: 'query', key: 'filter' },
      { type: 'cookie', key: 'ts-branch' },
    ]);
    expect(home?.headers).toEqual([
      { key: 'Vercel-CDN-Cache-Control', value: 'public, s-maxage=60' },
    ]);
    const localizedHome = rules.find(r => r.source === '/:locale(zh-Hant|ja|en)');
    expect(localizedHome?.headers).toEqual(home?.headers);

    const past = rules.find((r) => r.source === '/streams');
    expect(past?.missing.map((m) => m.key)).toEqual([
      'range',
      'year',
      'from',
      'to',
      'game',
      'platform',
      'branch',
      'member',
      'dur',
      'flag',
      'sort',
      'page',
    ]);
    // The bare rule must not carry `has`; the recent view (`?range=3d`, the
    // old `/filter/recent`) is its own object, pinned by `has` and guarded
    // against every other facet by `missing`.
    expect(past).not.toHaveProperty('has');
    const recent = rules.find((r) => r.source === '/streams' && 'has' in r);
    expect(recent?.has).toEqual([{ type: 'query', key: 'range', value: '3d' }]);
    expect(recent?.missing.map((m) => m.key)).toEqual([
      'year',
      'from',
      'to',
      'game',
      'platform',
      'branch',
      'member',
      'dur',
      'flag',
      'sort',
      'page',
    ]);
    expect(recent?.headers).toEqual([
      { key: 'Vercel-CDN-Cache-Control', value: TEMP_UNCACHE_CDN_CACHE_CONTROL },
    ]);
    // The negotiated and localized rules pin the same recent destination twin:
    // not a way to store arbitrary filter combinations.
    expect(rules.filter((r) => 'has' in r)).toHaveLength(2);

    const live = rules.find((r) => r.source === '/streams/live');
    expect(live?.missing.map((m) => m.key)).toEqual(['game', 'platform', 'branch', 'member']);
    const upcoming = rules.find((r) => r.source === '/streams/upcoming');
    expect(upcoming?.missing.map((m) => m.key)).toEqual([
      'game',
      'platform',
      'branch',
      'member',
      'cursor',
      'page',
    ]);
    // The old `/filter/:type` family is gone; nothing may resurrect it.
    expect(rules.some((r) => r.source.includes('/filter/'))).toBe(false);
    // The published language entries mirror their negotiated rules exactly
    // (the SEO entry test walks every entry path; this pins the two new ones).
    const localizedPast = rules.find((r) => r.source === '/:locale(zh-Hant|zh-Hans|ja|en)/streams');
    expect(localizedPast?.missing).toEqual(past?.missing);
    const localizedUpcoming = rules.find((r) => r.source === '/:locale(zh-Hant|zh-Hans|ja|en)/streams/upcoming');
    expect(localizedUpcoming?.missing).toEqual(upcoming?.missing);
    expect(rules.find((r) => r.source === '/:locale(zh-Hant|zh-Hans|ja|en)/streams/live')?.missing).toEqual(live?.missing);
    expect(rules.find((r) => r.source === '/:locale(zh-Hant|zh-Hans|ja|en)/streams' && 'has' in r)?.missing).toEqual(recent?.missing);

    const chat = rules.find((r) => r.source === '/channels/chat');
    expect(chat?.headers[0]?.value).toBe(TEMP_UNCACHE_CHAT_SHELL_CACHE_CONTROL);
  });
});

describe('TEMP-UNCACHE CDN HTML stays session-free', () => {
  it('does not call getSession / getRequestLocale / cookies / headers on audited routes or their server imports', () => {
    for (const rel of AUDITED_SERVER_FILES) {
      for (const abs of collectServerGraph(rel)) {
        const src = sourceWithoutComments(readFileSync(abs, 'utf8'));
        const label = relative(webRoot, abs);
        expect(src, label).not.toMatch(FORBIDDEN_CALL);
        expect(src, label).not.toMatch(NEXT_HEADERS_IMPORT);
      }
    }
  });

  it('takes /channels loading locale from I18nProvider, not DEFAULT_LOCALE', () => {
    const src = readFileSync(join(webRoot, 'app/[locale]/channels/loading.tsx'), 'utf8');
    expect(src).toMatch(/useI18n/);
    expect(sourceWithoutComments(src)).not.toMatch(/\bDEFAULT_LOCALE\b/);
    expect(sourceWithoutComments(src)).not.toMatch(/\bgetRequestLocale\s*\(/);
  });

  it('wires the builder from next.config and does not re-introduce auth-cookie missing guards', () => {
    expect(NEXT_CONFIG).toMatch(/buildTempUncacheCdnHeaders/);
    expect(NEXT_CONFIG).not.toMatch(/supabaseAuthCookieNames/);
    expect(NEXT_CONFIG).not.toMatch(/auth-token/);
  });
});
