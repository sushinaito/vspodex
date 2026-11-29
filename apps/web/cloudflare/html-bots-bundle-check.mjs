/**
 * Post-build guard (runs at the end of `pnpm cf:build`): Next's HTML-limited
 * bot pattern must never classify a request User-Agent on the server in its
 * upstream, quadratic form.
 *
 * Next (16.3.3 through 16.4.6) ships `[\w-]+-Google|Google-[\w-]+|…`, which
 * backtracks quadratically on long word/hyphen runs: a 32K-character User-Agent cost
 * ~5 s of Worker time per page render before `patches/next@16.4.6.patch`
 * rewrote it as `(?:^[\w-]+|[\w-])-Google|Google-[\w-]|…`. The build carries
 * the pattern in several encodings, and a Next or OpenNext upgrade can change
 * which ones ship:
 *
 * - regex literals bundled from `next/dist{,/esm}/shared/lib/router/utils/html-bots.js`
 *   (base-server and the app-page template; fixed by the patch);
 * - the escaped string Next serializes as `htmlLimitedBots` into
 *   required-server-files.json and the inlined config (fixed by the patch,
 *   because the default is the patched regex's `.source`);
 * - the precompiled `app-page*.runtime.prod.js` copy, deliberately left
 *   unpatched: its only uses are a dead `.source;` statement and a client
 *   prefetch guard on `window.navigator.userAgent`, which never runs on the
 *   server. (`server.runtime.prod.js` uses its copy server-side, and today's
 *   Worker does not bundle it. If it ever does, this check fails.)
 *
 * Any other occurrence of an upstream run in a server-side file of
 * `.open-next` fails the build, as does a bundle with no patched copy at all
 * (the scan could not tell). Code outside `.open-next` that wrangler bundles
 * (`cloudflare/*.mjs`) is not scanned; it imports the patched modules.
 *
 * TypeScript's existing build-time parser separates literal tokens from comments
 * and resolves each regex binding across the complete file. Only dead .source
 * expressions and Next's exact browser prefetch condition are exempted.
 * Unparseable output carrying an upstream pattern fails closed.
 */
import { readdirSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** `[\w-]` in either order, as a regex literal (`\w`) or escaped up to twice (`\\w`, `\\\\w`). */
const WORD_HYPHEN = String.raw`\[(?:\\{1,4}w\\{0,4}-|\\{0,4}-\\{1,4}w)\]`;
/** Either upstream run: `[\w-]+-Google` or `Google-[\w-]+`. */
const UPSTREAM_RUN = new RegExp(String.raw`(${WORD_HYPHEN})\+-Google|Google-(${WORD_HYPHEN})\+`, 'g');
/** The patched alternation, in any of those encodings. */
const PATCHED_PREFIX = /\(\?:\^\[\\{1,4}w-\]\+\|\[\\{1,4}w-\]\)-Google\|Google-\[\\{1,4}w-\]\|/g;
/** Parse JavaScript without loading libraries, imports, or executing bundle code. */
function parseBundle(text) {
  const name = '/bundle.js';
  const options = { allowJs: true, noLib: true, noResolve: true, target: ts.ScriptTarget.Latest };
  const source = ts.createSourceFile(name, text, options.target, true, ts.ScriptKind.JS);
  const host = {
    getSourceFile: (file) => file === name ? source : undefined,
    getDefaultLibFileName: () => '', writeFile() {}, getCurrentDirectory: () => '/',
    getDirectories: () => [], fileExists: (file) => file === name,
    readFile: (file) => file === name ? text : undefined,
    getCanonicalFileName: (file) => file, useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
  };
  const program = ts.createProgram([name], options, host);
  return { source, checker: program.getTypeChecker() };
}

function isPatternLiteral(node) {
  return ts.isRegularExpressionLiteral(node) || ts.isStringLiteralLike(node)
    || node.kind === ts.SyntaxKind.TemplateHead || node.kind === ts.SyntaxKind.TemplateMiddle
    || node.kind === ts.SyntaxKind.TemplateTail;
}

function isDeadSource(use) {
  const access = use.parent;
  return ts.isPropertyAccessExpression(access) && access.expression === use
    && access.name.text === 'source' && ts.isExpressionStatement(access.parent);
}

/** Accept only Next's exact browser prefetch condition, including its arguments. */
function isClientGuard(use, source, checker) {
  const access = use.parent;
  if (!ts.isPropertyAccessExpression(access) || access.expression !== use || access.name.text !== 'test') return false;
  const call = access.parent;
  if (!ts.isCallExpression(call) || call.expression !== access) return false;
  let node = call;
  while (node.parent && !ts.isIfStatement(node.parent)) node = node.parent;
  if (!node.parent || node.parent.expression !== node) return false;
  let shadowedWindow = false;
  function inspect(child) {
    if (ts.isIdentifier(child) && child.text === 'window' && checker.getSymbolAtLocation(child)) shadowedWindow = true;
    ts.forEachChild(child, inspect);
  }
  inspect(node);
  if (shadowedWindow) return false;
  const id = '([A-Za-z_$][\\w$]*)';
  const guard = new RegExp(`^${id}=${id}=window\\.navigator\\.userAgent,${id}\\.test\\(\\1\\)\\|\\|${id}\\.test\\(\\2\\)$`);
  const match = guard.exec(node.getText(source));
  return match !== null && match[4] === use.text;
}

/**
 * Scan literal tokens, excluding real comments. Resolve references by lexical
 * symbol across the whole file; newlines never delimit a binding's scope.
 * Ambiguous/unparseable output and non-variable regex definitions fail closed.
 */
export function scanForQuadraticBotPattern(text) {
  const rawUpstream = [...text.matchAll(UPSTREAM_RUN)];
  const rawLinear = [...text.matchAll(PATCHED_PREFIX)];
  if (!rawUpstream.length && !rawLinear.length) return { linear: 0, clientOnly: 0, violations: [] };
  const { source, checker } = parseBundle(text);
  if (rawUpstream.length && source.parseDiagnostics.length) {
    return { linear: 0, clientOnly: 0, violations: [{ at: 0,
      reason: 'unparseable output containing an upstream pattern', context: text.slice(0, 120) }] };
  }
  const literals = [];
  const references = new Map();
  function visit(node) {
    if (isPatternLiteral(node)) literals.push(node);
    if (ts.isIdentifier(node)) {
      let symbol = checker.getSymbolAtLocation(node);
      // `{ re }` has a property-name symbol separate from the captured value.
      // Record the value reference so an object/export/return escape is unsafe.
      if (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
        symbol = checker.getShorthandAssignmentValueSymbol(node.parent) ?? symbol;
      }
      if (ts.isExportSpecifier(node.parent)) symbol = checker.getExportSpecifierLocalTargetSymbol(node.parent) ?? symbol;
      if (symbol) {
        if (!references.has(symbol)) references.set(symbol, []);
        references.get(symbol).push(node);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  const contains = (node, at) => node.getStart(source) <= at && at < node.end;
  const linear = rawLinear.filter((match) => literals.some((node) => contains(node, match.index))).length;
  const violations = [];
  const seen = new Set();
  let clientOnly = 0;
  for (const match of rawUpstream) {
    const literal = literals.find((node) => contains(node, match.index));
    if (!literal || seen.has(literal)) continue; // Comments are outside literal tokens.
    seen.add(literal);
    const at = match.index;
    const context = text.slice(Math.max(0, at - 80), at + 40);
    if (!ts.isRegularExpressionLiteral(literal)) {
      violations.push({ at, reason: 'escaped string (compiled server-side as htmlLimitedBots)', context });
      continue;
    }
    const declaration = literal.parent;
    const symbol = ts.isVariableDeclaration(declaration) && declaration.initializer === literal
      && ts.isIdentifier(declaration.name) ? checker.getSymbolAtLocation(declaration.name) : undefined;
    const statement = declaration.parent?.parent;
    const exported = statement && ts.isVariableStatement(statement)
      && statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (!symbol || exported) {
      violations.push({ at, reason: 'regex literal without a recognizable binding', context });
      continue;
    }
    const uses = (references.get(symbol) ?? []).filter((node) => node !== declaration.name);
    const unsafe = uses.find((use) => !isDeadSource(use) && !isClientGuard(use, source, checker));
    if (!uses.length || unsafe) {
      violations.push({ at: unsafe?.getStart(source) ?? at,
        reason: `\`${declaration.name.text}\` is used outside the client prefetch guard`, context });
    } else {
      clientOnly += 1;
    }
  }
  return { linear, clientOnly, violations };
}

function* serverFiles(dir, root = dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full);
    if (entry.isDirectory()) {
      // assets/ is served to browsers; cache/ holds prerendered data, not code.
      if (dir === root && (entry.name === 'assets' || entry.name === 'cache')) continue;
      yield* serverFiles(full, root);
    } else if (/\.(?:[cm]?js|json)$/.test(entry.name)) {
      yield { full, rel };
    }
  }
}

/** Scans an OpenNext output directory. Returns a report; `ok` is the verdict. */
export function checkOpenNextBundle(dir) {
  let linear = 0;
  const clientOnly = [];
  const violations = [];
  let files = 0;
  for (const { full, rel } of serverFiles(dir)) {
    files += 1;
    const text = readFileSync(full, 'utf8');
    if (!text.includes('-Google')) continue;
    const result = scanForQuadraticBotPattern(text);
    linear += result.linear;
    if (result.clientOnly) clientOnly.push(`${rel} (${result.clientOnly})`);
    for (const violation of result.violations) violations.push({ file: rel, ...violation });
  }
  return { ok: violations.length === 0 && linear > 0, files, linear, clientOnly, violations };
}

function main() {
  const dir = process.argv[2] ?? fileURLToPath(new URL('../.open-next', import.meta.url));
  const report = checkOpenNextBundle(dir);
  console.log(`html-bots bundle check: ${report.files} server files, ${report.linear} patched copies, `
    + `${report.clientOnly.length} client-only upstream copies${report.clientOnly.length ? `: ${report.clientOnly.join(', ')}` : ''}`);
  for (const v of report.violations) console.error(`  ${v.file}@${v.at}: ${v.reason}\n    …${v.context}…`);
  if (report.linear === 0) console.error('  no patched copy found: was the build made from a patched `next` install?');
  if (!report.ok) {
    console.error('html-bots bundle check FAILED: see patches/README.md (next@16.4.6).');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
