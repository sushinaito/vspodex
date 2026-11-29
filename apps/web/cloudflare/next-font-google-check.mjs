#!/usr/bin/env node
/**
 * Regression check for cold `next build` failures on `next/font/google`
 * (vercel/next.js#99114; our cold builds of Nov 20, 2026).
 *
 * Google Fonts sometimes answers a css2 request with extensionless font URLs:
 *
 *   src: url(https://fonts.gstatic.com/l/font?kit=…&skey=…&v=v12) format('woff2');
 *
 * Turbopack before Next 16.4 (#100158) split its internal font-file query at
 * that `&`, so `next build` failed with "next/font/google queries have exactly
 * one entry". A warm `.next/cache` hides the bug, because the stylesheet fetch
 * is cached, so only fresh worktrees failed.
 *
 * This builds a one-page fixture with Turbopack twice, with no request leaving
 * the machine. The stylesheet comes from Next's NEXT_FONT_GOOGLE_MOCKED_RESPONSES
 * hook, and the font files from a loopback server. One build uses the usual
 * `/s/…woff2` URLs (the control), the other the `/l/font?kit=…&skey=…` shape.
 * Each build must pass, request every font URL, self-host exactly the served
 * bytes and leave no loopback URL or internal import in the CSS.
 *
 * Run it after every Next upgrade (see patches/README.md):
 *
 *   node apps/web/cloudflare/next-font-google-check.mjs [--out <dir>]
 *
 * Exit 0 means both builds passed every check. `--out` saves a JSON report and
 * each build's log.
 */
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.resolve(webDir, '../..');
const require = createRequire(path.join(webDir, 'package.json'));
const nextVersion = require('next/package.json').version;
const nextBin = require.resolve('next/dist/bin/next');
const { getFontAxes } = require('next/dist/compiled/@next/font/dist/google/get-font-axes.js');
const { getGoogleFontsUrl } = require('next/dist/compiled/@next/font/dist/google/get-google-fonts-url.js');

const BUG_SIGNATURE = 'next/font/google queries have exactly one entry';
const FAMILY = 'Plus Jakarta Sans';
const WEIGHTS = ['400', '500', '600', '700'];
// Google's shape for a variable family: one file per subset, repeated for
// each requested weight, with the subset named in a comment.
const SUBSETS = [
  ['cyrillic-ext', 'U+0460-052F, U+1C80-1C8A, U+20B4, U+2DE0-2DFF, U+A640-A69F, U+FE2E-FE2F'],
  ['vietnamese', 'U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+1EA0-1EF9, U+20AB'],
  ['latin-ext', 'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+1E00-1E9F, U+2C60-2C7F, U+A720-A7FF'],
  ['latin', 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+2000-206F, U+20AC, U+2122, U+2212, U+FEFF, U+FFFD'],
];
const VARIANTS = [
  { name: 'control', fontPath: (kit) => `/s/plusjakartasans/v12/${kit}.woff2` },
  { name: 'extensionless', fontPath: (kit, skey) => `/l/font?kit=${kit}&skey=${skey}&v=v12` },
];
// Both builds share one deadline (each normally takes 3–7 s). The vitest
// wrapper allows this plus cleanup time before it sends SIGTERM.
const TOTAL_TIMEOUT_MS = 240_000;
const deadline = Date.now() + TOTAL_TIMEOUT_MS;

// What a signal or timeout must tear down: the running build's process group
// (Next starts child-process workers), loopback servers and fixture dirs.
const active = { child: null, servers: new Set(), dirs: new Set() };

function killBuildGroup(child) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
}

function cleanupNow() {
  killBuildGroup(active.child);
  for (const server of active.servers) server.close();
  for (const dir of active.dirs) rmSync(dir, { recursive: true, force: true });
}

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => {
    cleanupNow();
    console.error(`next-font-google-check: ${signal}, build killed and fixture removed`);
    process.exit(code);
  });
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function stylesheetFor(origin, fontPath) {
  const files = SUBSETS.map(([subset], i) => {
    const kit = `LDIoaomQNQcsA88c7O9yZ4KMCoOg4Ko${i}fixture${subset.replace(/-/g, '')}`;
    const bytes = Buffer.from(`wOF2 next-font-google-check ${subset}`);
    return { subset, url: origin + fontPath(kit, `ca4b9e62a7d41df${i}`), bytes };
  });
  const css = WEIGHTS.flatMap((weight) => SUBSETS.map(([subset, range], i) => [
    `/* ${subset} */`,
    '@font-face {',
    `  font-family: '${FAMILY}';`,
    '  font-style: normal;',
    `  font-weight: ${weight};`,
    '  font-display: swap;',
    `  src: url(${files[i].url}) format('woff2');`,
    `  unicode-range: ${range};`,
    '}',
  ].join('\n'))).join('\n') + '\n';
  return { css, files };
}

function writeFixture(dir, mockPath, stylesheetUrl, css) {
  mkdirSync(path.join(dir, 'app'), { recursive: true });
  writeFileSync(path.join(dir, 'next.config.mjs'),
    `export default { turbopack: { root: ${JSON.stringify(repoRoot)} } };\n`);
  writeFileSync(path.join(dir, 'app', 'layout.js'), [
    "import { Plus_Jakarta_Sans } from 'next/font/google';",
    '',
    `const jakarta = Plus_Jakarta_Sans({ subsets: ['latin'], display: 'swap', weight: ${JSON.stringify(WEIGHTS)}, variable: '--font-sans' });`,
    '',
    'export default function RootLayout({ children }) {',
    '  return <html lang="en" className={jakarta.variable}><body>{children}</body></html>;',
    '}',
    '',
  ].join('\n'));
  writeFileSync(path.join(dir, 'app', 'page.js'),
    'export default function Page() {\n  return <p>next/font/google check</p>;\n}\n');
  writeFileSync(mockPath, `module.exports = ${JSON.stringify({ [stylesheetUrl]: css }, null, 2)};\n`);
}

function runBuild(dir, mockPath) {
  const env = { NEXT_TELEMETRY_DISABLED: '1', CI: '1', NEXT_FONT_GOOGLE_MOCKED_RESPONSES: mockPath };
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'USER', 'LANG', 'SHELL']) if (process.env[key]) env[key] = process.env[key];
  return new Promise((resolve) => {
    const started = Date.now();
    const budget = Math.max(0, deadline - started);
    // `detached` gives the build its own process group, so a timeout or a
    // signal can kill Next's workers along with it.
    const child = spawn(process.execPath, [nextBin, 'build', dir], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    active.child = child;
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    const timer = setTimeout(() => {
      log += `\n[check] build exceeded the shared ${TOTAL_TIMEOUT_MS} ms deadline\n`;
      killBuildGroup(child);
    }, budget);
    // 'exit', not 'close': a surviving worker could hold the pipes open.
    child.on('exit', (status, signal) => {
      clearTimeout(timer);
      killBuildGroup(child); // reap any worker left in the group
      child.stdout.destroy();
      child.stderr.destroy();
      active.child = null;
      resolve({ status, signal, ms: Date.now() - started, log });
    });
  });
}

function listFiles(dir, ext) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith(ext)) out.push(path.join(entry.parentPath ?? entry.path, entry.name));
  }
  return out;
}

async function checkVariant(variant, parentDir) {
  const requests = [];
  let served = new Map();
  const server = createServer((req, res) => {
    requests.push(req.url);
    const bytes = served.get(req.url);
    if (!bytes) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': 'font/woff2', 'content-length': bytes.length }).end(bytes);
  });
  active.servers.add(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(path.join(parentDir, `${variant.name}-`));
  try {
    const stylesheetUrl = getGoogleFontsUrl(FAMILY, getFontAxes(FAMILY, WEIGHTS, ['normal'], undefined), 'swap');
    const { css, files } = stylesheetFor(origin, variant.fontPath);
    served = new Map(files.map((f) => [f.url.slice(origin.length), f.bytes]));
    const mockPath = path.join(dir, 'google-fonts-mock.cjs');
    writeFixture(dir, mockPath, stylesheetUrl, css);

    const build = await runBuild(dir, mockPath);
    const checks = [];
    const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });
    check('next build exits 0', build.status === 0, { status: build.status, signal: build.signal });
    check(`log has no "${BUG_SIGNATURE}"`, !build.log.includes(BUG_SIGNATURE));
    const unexpected = requests.filter((u) => !served.has(u));
    check('every font URL was requested from the loopback server', [...served.keys()].every((u) => requests.includes(u)),
      { requested: requests.length, unique: new Set(requests).size, expected: served.size });
    check('no unexpected loopback request', unexpected.length === 0, unexpected.length ? { unexpected } : undefined);
    if (build.status === 0) {
      const nextDir = path.join(dir, '.next');
      const media = listFiles(path.join(nextDir, 'static', 'media'), '.woff2').map((f) => sha256(readFileSync(f)));
      const expected = files.map((f) => sha256(f.bytes));
      check('self-hosted woff2 files are exactly the served bytes',
        media.length === expected.length && expected.every((h) => media.includes(h)), { emitted: media.length, expected: expected.length });
      const cssText = listFiles(path.join(nextDir, 'static'), '.css').map((f) => readFileSync(f, 'utf8')).join('\n');
      const faces = (cssText.match(/@font-face/g) ?? []).length;
      check('emitted CSS has the font faces', faces >= WEIGHTS.length * SUBSETS.length, { faces });
      check('emitted CSS points only at self-hosted files',
        !cssText.includes('127.0.0.1') && !cssText.includes('@vercel/turbopack-next') && /url\(\.\.\/media\/[^)]+\.woff2\)/.test(cssText));
    }
    return {
      variant: variant.name,
      sampleFontUrl: files[0].url.replace(origin, '<loopback>'),
      ok: checks.every((c) => c.ok),
      knownBug: build.log.includes(BUG_SIGNATURE),
      buildMs: build.ms,
      checks,
      log: build.log,
    };
  } finally {
    server.close();
    active.servers.delete(server);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const outIndex = process.argv.indexOf('--out');
  const outDir = outIndex > 0 ? path.resolve(process.argv[outIndex + 1]) : null;
  // The fixture must sit under the workspace so `next` resolves from apps/web.
  const parentDir = mkdtempSync(path.join(webDir, '.next-font-check-'));
  active.dirs.add(parentDir);
  const results = [];
  try {
    for (const variant of VARIANTS) results.push(await checkVariant(variant, parentDir));
  } finally {
    rmSync(parentDir, { recursive: true, force: true });
    active.dirs.delete(parentDir);
  }
  let commit = null;
  try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(); } catch { /* not a checkout */ }
  const report = {
    check: 'next-font-google-check',
    ranAt: new Date().toISOString(),
    commit,
    nextVersion,
    node: process.version,
    ok: results.every((r) => r.ok),
    results: results.map(({ log, ...r }) => r),
  };
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.variant} (${r.sampleFontUrl}) in ${r.buildMs} ms`);
    for (const c of r.checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.detail ? ` ${JSON.stringify(c.detail)}` : ''}`);
    if (!r.ok) console.log(`  build log tail:\n${r.log.slice(-3000).replace(/^/gm, '    ')}`);
  }
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, 'next-font-google-check.json'), JSON.stringify(report, null, 2) + '\n');
    for (const r of results) writeFileSync(path.join(outDir, `next-font-google-check-${r.variant}.log`), r.log);
  }
  console.log(`next/font/google check on Next ${nextVersion}: ${report.ok ? 'PASS' : 'FAIL'}`);
  if (!report.ok) {
    if (results.some((r) => r.knownBug)) console.log(`  "${BUG_SIGNATURE}" is vercel/next.js#99114; Next 16.4 fixed it (#100158).`);
    process.exitCode = 1;
  }
}

await main();
