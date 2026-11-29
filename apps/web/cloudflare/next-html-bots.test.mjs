import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkOpenNextBundle, scanForQuadraticBotPattern } from './html-bots-bundle-check.mjs';

/**
 * `patches/next@16.4.6.patch` linearizes Next's HTML-limited bot pattern,
 * which every uncached page render evaluates against the request User-Agent
 * (base-server and the app-page template, up to five times per render).
 * Upstream's `[\w-]+-Google` made a 32K-character User-Agent cost ~5 s of
 * Worker time per render. These tests pin the patch to the installed Next
 * and check that classification is unchanged for every input, both where
 * Next tests the pattern unanchored and inside its PPR bypass rule.
 */
const require = createRequire(import.meta.url);
const nextDir = path.dirname(require.resolve('next/package.json'));
const { version } = require('next/package.json');
const { HTML_LIMITED_BOT_UA_RE } = require('next/dist/shared/lib/router/utils/html-bots.js');
const { getBotType, isBot, HTML_LIMITED_BOT_UA_RE_STRING } = require('next/dist/shared/lib/router/utils/is-bot.js');
const { shouldServeStreamingMetadata } = require('next/dist/server/lib/streaming-metadata.js');
const { matchHas } = require('next/dist/shared/lib/router/utils/prepare-destination.js');
const readNext = (file) => readFileSync(path.join(nextDir, file), 'utf8');

// Next 16.4.6's pattern, verbatim (unchanged since 16.3.3); the unpatched
// runtime copies pin it below.
const UPSTREAM_SOURCE = String.raw`[\w-]+-Google|Google-[\w-]+|Chrome-Lighthouse|Slurp|DuckDuckBot|baiduspider|yandex|sogou|bitlybot|tumblr|vkShare|quora link preview|redditbot|ia_archiver|Bingbot|BingPreview|applebot|facebookexternalhit|facebookcatalog|Twitterbot|LinkedInBot|Slackbot|Discordbot|WhatsApp|SkypeUriPreview|Yeti|googleweblight`;
const UPSTREAM = new RegExp(UPSTREAM_SOURCE, 'i'); // quadratic: short inputs only
// The run survives only where `^` pins it, so it is tried once per test.
const ANCHORED_RUN = String.raw`(?:^[\w-]+|[\w-])`;
const PATCHED_SOURCE = UPSTREAM_SOURCE
  .replace(String.raw`[\w-]+-Google`, `${ANCHORED_RUN}-Google`)
  .replace(String.raw`Google-[\w-]+`, String.raw`Google-[\w-]`);
const DOM_BOT = /Googlebot(?!-)|Googlebot$/i;
// With cacheComponents/PPR, next build emits a user-agent rule into the
// prerender manifest's experimentalBypassFor, and matchHas compiles its value
// as `^${value}$` (no `i`). Since Next 16.4 (#96584) the value is
// `.*(?:${source}).*` (build/index.js), so a bot token anywhere in the
// User-Agent counts. Before 16.4 it was the bare source, which anchored the
// first alternative at position 0; `legacyBypasses` keeps that form covered.
const bypassRule = (value) => [{ type: 'header', key: 'user-agent', value: `.*(?:${value}).*` }];
const bypasses = (ua, value) => matchHas({ headers: { 'user-agent': ua } }, {}, bypassRule(value), []) !== false;
const legacyBypasses = (ua, value) =>
  matchHas({ headers: { 'user-agent': ua } }, {}, [{ type: 'header', key: 'user-agent', value }], []) !== false;

describe('patched next html-bots (patches/next@16.4.6.patch)', () => {
  it('targets the installed Next version', () => {
    // On a Next upgrade: compare the new html-bots.js with UPSTREAM_SOURCE.
    // Re-create the patch if `[\w-]+` runs remain, or drop it (and the
    // cf:build check) once upstream is linear. See patches/README.md.
    expect(version).toBe('16.4.6');
  });

  it('linearizes both module formats and the default htmlLimitedBots string', () => {
    expect(PATCHED_SOURCE).not.toBe(UPSTREAM_SOURCE);
    // The only unbounded quantifier left is the `^`-pinned run.
    expect(PATCHED_SOURCE.split(ANCHORED_RUN)).toHaveLength(2);
    expect(PATCHED_SOURCE.replace(ANCHORED_RUN, '')).not.toMatch(/[+*]|\{\d+,\}/);
    expect(HTML_LIMITED_BOT_UA_RE.source).toBe(PATCHED_SOURCE);
    expect(HTML_LIMITED_BOT_UA_RE.flags).toBe('i');
    // Next serializes this default into required-server-files.json at build.
    expect(HTML_LIMITED_BOT_UA_RE_STRING).toBe(PATCHED_SOURCE);
    // Turbopack compiles the app-page template's copy from the ESM module.
    expect(readNext('dist/esm/shared/lib/router/utils/html-bots.js'))
      .toContain(`export const HTML_LIMITED_BOT_UA_RE = /${PATCHED_SOURCE}/i;`);
  });

  it('leaves the precompiled page runtimes a client-only upstream copy', () => {
    for (const runtime of ['app-page-turbo', 'app-page-turbo-experimental', 'app-page', 'app-page-experimental']) {
      const text = readNext(`dist/compiled/next-server/${runtime}.runtime.prod.js`);
      expect(text, runtime).toContain(`/${UPSTREAM_SOURCE}/i`);
      expect(scanForQuadraticBotPattern(text), runtime).toEqual({ linear: 0, clientOnly: 1, violations: [] });
    }
    // Positive control: the precompiled server runtime classifies request
    // User-Agents with its copy. The Worker does not bundle it today, and the
    // cf:build check fails if it ever does. The scan flags it through the
    // `.source` export (the htmlLimitedBots default) and server references
    // across the complete binding scope.
    const server = scanForQuadraticBotPattern(readNext('dist/compiled/next-server/server.runtime.prod.js'));
    expect(server.clientOnly).toBe(0);
    // The binding is a minified name (`tV` in 16.3.3, `t1` in 16.4.6).
    expect(server.violations.map((v) => v.reason))
      .toContainEqual(expect.stringMatching(/^`[\w$]+` is used outside the client prefetch guard$/));
  });
});

describe('bot classification is unchanged', () => {
  const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
  const googlebot = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
  const edges = [
    '', '-Google', 'x-Google', '--Google', ' -Google', '_-Google', '.-Google', 'é-Google', 'xGoogle', 'Google',
    'Google-', 'Google-x', 'Google--', 'Google- ', 'Google-.', 'Google-é', 'google-X', 'x-GOOGLE',
    'AdsBot-Google-Mobile', 'Mediapartners-Google', 'Storebot-Google/1.0', 'Google-InspectionTool/1.0',
    'Google-Extended', 'APIs-Google (+https://developers.google.com/webmasters/APIs-Google.html)',
    googlebot, 'Googlebot-Image/1.0', chrome, 'curl/8.7.1', 'Twitterbot/1.0', 'Slackbot-LinkExpanding 1.0',
    'facebookexternalhit/1.1', 'Discordbot/2.0', 'Mozilla/5.0 (compatible; bingbot/2.0)', `${chrome} Chrome-Lighthouse`,
    'mediapartners-google', 'Mediapartners-GOOGLE', 'AdsBot-Google (+http://www.google.com/adsbot.html)',
    ' Mediapartners-Google', 'Mozilla/5.0 (compatible; Mediapartners-Google/2.1)', 'googleweblight', 'xgoogleweblight',
    `${'a'.repeat(4000)}-Google`, `Google-${'a'.repeat(4000)}`, `${'-'.repeat(4000)}Google`, `Mozilla/5.0 ${'A'.repeat(4000)}`,
  ];
  const tokens = ['-Google', 'Google-', 'google', 'GOOGLE', 'Google', '-', '_', ' ', '/', ';', '(', ')', '.', 'a', 'Z', '9',
    'é', 'Mediapartners', 'AdsBot', 'Googlebot', 'Twitterbot', 'Slackbot', 'bingbot', 'Chrome-Lighthouse', 'Yeti',
    'quora link preview', 'Mozilla/5.0 ', 'Chrome/140 '];
  // Seeded (mulberry32) so a failure reproduces.
  let seed = 0x1d2c3b4a;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const fuzz = Array.from({ length: 4000 }, () =>
    Array.from({ length: 1 + Math.floor(random() * 8) }, () => tokens[Math.floor(random() * tokens.length)]).join(''));

  it('matches upstream through every Next entry point', () => {
    const corpus = [...edges, ...fuzz];
    const mismatches = [];
    let html = 0;
    let bypass = 0;
    for (const ua of corpus) {
      const limited = UPSTREAM.test(ua);
      const wrapped = bypasses(ua, UPSTREAM_SOURCE);
      if (limited) html += 1;
      if (wrapped) bypass += 1;
      const expected = {
        re: limited,
        botType: DOM_BOT.test(ua) ? 'dom' : limited ? 'html' : undefined,
        isBot: DOM_BOT.test(ua) || limited,
        streaming: !(ua && limited),
        bypass: wrapped,
        legacyBypass: legacyBypasses(ua, UPSTREAM_SOURCE),
      };
      const actual = {
        re: HTML_LIMITED_BOT_UA_RE.test(ua),
        botType: getBotType(ua),
        isBot: isBot(ua),
        streaming: shouldServeStreamingMetadata(ua, undefined),
        bypass: bypasses(ua, HTML_LIMITED_BOT_UA_RE_STRING),
        legacyBypass: legacyBypasses(ua, HTML_LIMITED_BOT_UA_RE_STRING),
      };
      if (JSON.stringify(actual) !== JSON.stringify(expected)) mismatches.push({ ua: ua.slice(0, 80), expected, actual });
    }
    expect(mismatches).toEqual([]);
    // The corpus exercises both outcomes in both contexts, not just one.
    for (const hits of [html, bypass]) {
      expect(hits).toBeGreaterThan(corpus.length / 10);
      expect(corpus.length - hits).toBeGreaterThan(corpus.length / 10);
    }
  });

  it('bypasses for bot tokens embedded in complete User-Agent strings (Next 16.4 rule)', () => {
    for (const ua of [
      'Mozilla/5.0 (compatible; Mediapartners-Google/2.1)',
      'AdsBot-Google (+http://www.google.com/adsbot.html)',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; Storebot-Google/1.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
      'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
      'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      'Mozilla/5.0 (Linux; Android 10) Chrome/140.0 Mobile Safari/537.36 Chrome-Lighthouse',
    ]) {
      expect(bypasses(ua, UPSTREAM_SOURCE), ua).toBe(true);
      expect(bypasses(ua, HTML_LIMITED_BOT_UA_RE_STRING), ua).toBe(true);
    }
    const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
    expect(bypasses(chrome, HTML_LIMITED_BOT_UA_RE_STRING)).toBe(false);
  });

  it('keeps crawlers that start with a `-Google` token in the pre-16.4 bare rule', () => {
    // Historical: before #96584 the rule anchored the first alternative at
    // position 0, so shortening the run everywhere (`[\w-]-Google`) would
    // have dropped these. The `^`-pinned branch keeps them.
    for (const ua of ['Mediapartners-Google', 'AdsBot-Google (+http://www.google.com/adsbot.html)', 'Storebot-Google/1.0']) {
      expect(legacyBypasses(ua, UPSTREAM_SOURCE), ua).toBe(true);
      expect(legacyBypasses(ua, HTML_LIMITED_BOT_UA_RE_STRING), ua).toBe(true);
    }
  });

  it('classifies a 128 KiB User-Agent in linear time', () => {
    // Upstream took ~1.4 s per call at 32K characters and ~20 s at 120K
    // (Node 22). Cloudflare admits ~128 KB of request headers. The 32K pass
    // fails fast before the 128K pass would take minutes.
    const shapes = {
      word: (n) => `Mozilla/5.0 ${'A'.repeat(n)}`,
      wordHyphen: (n) => `Mozilla/5.0 ${'a-'.repeat(n / 2)}`,
      // Runs from position 0 exercise the `^`-pinned branch.
      leadingRun: (n) => 'a'.repeat(n),
      hyphenNearMiss: (n) => `${'-'.repeat(n)}Googl`,
      suffixNearMiss: (n) => 'x-Googl'.repeat(Math.ceil(n / 7)),
      prefixNearMiss: (n) => 'Google'.repeat(Math.ceil(n / 6)),
    };
    for (const n of [32 * 1024, 128 * 1024]) {
      for (const [name, shape] of Object.entries(shapes)) {
        const ua = shape(n);
        const started = performance.now();
        getBotType(ua);
        isBot(ua);
        shouldServeStreamingMetadata(ua, undefined);
        bypasses(ua, HTML_LIMITED_BOT_UA_RE_STRING);
        legacyBypasses(ua, HTML_LIMITED_BOT_UA_RE_STRING);
        expect(performance.now() - started, `${name} at ${n} chars`).toBeLessThan(100);
      }
    }
  }, 60_000);
});

describe('cf:build bundle check', () => {
  const patched = `/${PATCHED_SOURCE}/i`;
  const upstream = `/${UPSTREAM_SOURCE}/i`;

  it.each([
    'const patterns={aj};export function classify(req){return patterns.aj.test(req.headers["user-agent"])}',
    'export default {aj};',
    'module.exports={aj};',
    'function patterns(){return {aj}}',
  ])('rejects an upstream binding escaping through shorthand: %s', (escape) => {
    const result = scanForQuadraticBotPattern(`const aj=${upstream};aj.source;${escape}`);
    expect(result.clientOnly).toBe(0);
    expect(result.violations).toHaveLength(1);
  });

  it('fails the directory and CLI when a patched copy accompanies a live shorthand escape', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'html-bots-shorthand-'));
    try {
      const unsafeFile = path.join(dir, 'unsafe.mjs');
      writeFileSync(unsafeFile, `const aj=${upstream};aj.source;const patterns={aj};`
        + 'export function classify(req){return patterns.aj.test(req.headers["user-agent"])}');
      writeFileSync(path.join(dir, 'patched.mjs'), `const patched=${patched};`);
      const { classify } = await import(/* @vite-ignore */ pathToFileURL(unsafeFile).href);
      expect(classify({ headers: { 'user-agent': 'Twitterbot/1.0' } })).toBe(true);
      expect(classify({ headers: { 'user-agent': 'Mozilla/5.0 Chrome' } })).toBe(false);
      const report = checkOpenNextBundle(dir);
      expect(report.linear).toBe(1);
      expect(report.ok).toBe(false);
      expect(report.violations).toHaveLength(1);
      const cli = spawnSync(process.execPath,
        [fileURLToPath(new URL('./html-bots-bundle-check.mjs', import.meta.url)), dir],
        { encoding: 'utf8', timeout: 10_000 });
      expect(cli.error).toBeUndefined();
      expect(cli.status).toBe(1);
      expect(cli.stderr).toContain('html-bots bundle check FAILED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not count a patched pattern in a comment as installed code', () => {
    expect(scanForQuadraticBotPattern(`// ${patched}`).linear).toBe(0);
  });

  it('accepts patched copies in every encoding', () => {
    const bundle = [
      `var HTML_LIMITED_BOT_UA_RE=${patched};`,
      `htmlLimitedBots:${JSON.stringify(PATCHED_SOURCE)},`,
      `{"htmlLimitedBots": ${JSON.stringify(PATCHED_SOURCE)}}`,
      `JSON.parse(${JSON.stringify(JSON.stringify({ htmlLimitedBots: PATCHED_SOURCE }))})`,
    ].join('\n');
    expect(scanForQuadraticBotPattern(bundle)).toEqual({ linear: 4, clientOnly: 0, violations: [] });
  });

  it('rejects server-side upstream copies', () => {
    const cases = {
      exported: `export const aj=${upstream};aj.source;`,
      exportedAlias: `const aj=${upstream};aj.source;export { aj as botPattern };`,
      shadowedWindow: `let aj=${upstream};function p(window){var t,r;if(r=t=window.navigator.userAgent,aI.test(r)||aj.test(t))return null}`,
      closedComment: `/* generated */let aj=${upstream};function s(e){return aj.test(e)}`,
      cjs: `Object.defineProperty(exports,"HTML_LIMITED_BOT_UA_RE",{get:function(){return HTML_LIMITED_BOT_UA_RE}});var HTML_LIMITED_BOT_UA_RE=${upstream};`,
      unminified: `const HTML_LIMITED_BOT_UA_RE = ${upstream};\nfunction isBot(ua){return HTML_LIMITED_BOT_UA_RE.test(ua)}`,
      bareLiteral: `var m=a.i(556704);${upstream};`,
      inline: `if(${upstream}.test(req.headers["user-agent"]))x()`,
      serialized: `htmlLimitedBots:${JSON.stringify(UPSTREAM_SOURCE)},`,
      doublyEscaped: `JSON.parse(${JSON.stringify(JSON.stringify({ htmlLimitedBots: UPSTREAM_SOURCE }))})`,
      reorderedClass: String.raw`let aj=/[-\w]+-Google|Slurp/i;aj.test(ua)`,
      escapedHyphen: String.raw`let aj=/[\w\-]+-Google|Slurp/i;aj.test(ua)`,
      reusedName: `let aj=${upstream};function f(e){return aj.test(e.headers["user-agent"])}`,
      isomorphic: `let aj=${upstream};let u=typeof window<"u"?window.navigator.userAgent:h["user-agent"];aj.test(u)`,
      oneRunOnly: `let aj=/[\\w-]-Google|Google-[\\w-]+|Slurp/i;aj.test(ua)`,
    };
    for (const [name, text] of Object.entries(cases)) {
      expect(scanForQuadraticBotPattern(text).violations.length, name).toBeGreaterThan(0);
    }
  });

  it('accepts the upstream copy only as the client prefetch guard', () => {
    const guard = `let aj=${upstream},aI=/Googlebot(?!-)|Googlebot$/i;function aD(e){return e.origin}aj.source;`
      + 'function p(){var t,r;if(r=t=window.navigator.userAgent,aI.test(r)||aj.test(t))return null}';
    expect(scanForQuadraticBotPattern(guard)).toEqual({ linear: 0, clientOnly: 1, violations: [] });
    // A newline does not create a scope: this closes over the unsafe binding.
    expect(scanForQuadraticBotPattern(`${guard}\nfunction s(e){return aj.test(e)}`).violations).toHaveLength(1);
    // A genuinely separate binding must not taint the browser-only copy.
    expect(scanForQuadraticBotPattern(`${guard}\nfunction s(e){const aj=/safe/;return aj.test(e)}`).clientOnly).toBe(1);
    expect(scanForQuadraticBotPattern(`/* generated */let aj=${upstream};function s(e){return aj.test(e)}`).violations).toHaveLength(1);
    expect(scanForQuadraticBotPattern(`/* note\n */let aj=${upstream};function s(e){return aj.test(e)}`).violations).toHaveLength(1);
    expect(scanForQuadraticBotPattern(guard.replace('aj.source;', 'x=aj.source;')).violations).toHaveLength(1);
    // Comments about the pattern (Next's, this patch's, JSDoc) are not code.
    const comments = String.raw`// Note: The pattern [\w-]+-Google captures …` + '\n'
      + String.raw`/* upstream [\w-]+-Google backtracks */` + '\n'
      + String.raw`/** Google-[\w-]+ too */`;
    expect(scanForQuadraticBotPattern(`${comments}\nvar re=${patched};`))
      .toEqual({ linear: 1, clientOnly: 0, violations: [] });
  });
});
