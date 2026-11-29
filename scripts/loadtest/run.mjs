#!/usr/bin/env node
/**
 * Closed-model load generator for the tsubaki web app. Zero dependencies —
 * Node 20's global fetch is the whole client.
 *
 * WHY CLOSED-MODEL (fixed virtual users, not fixed RPS): this app's bottleneck
 * is a shared Supabase instance with `max_connections = 60`, ~23 of which are
 * already held by the worker at idle. An open-model generator that insists on
 * N requests/sec keeps piling on load after the database starts queueing, which
 * turns a measurement into an outage. With N virtual users each waiting for its
 * own response, offered load self-throttles the moment the server slows down —
 * you find the knee instead of driving past it.
 *
 * Two hard budgets abort the run regardless of the stage plan:
 *   --max-requests  total requests (default 5000)
 *   --max-mb        total response bytes (default 200 MB)
 * The byte budget exists because Supabase egress on this project has no grace
 * left; a runaway test is a billing event, not just a slow afternoon.
 *
 * Usage:
 *   node scripts/loadtest/run.mjs --target https://... --profile ramp
 *   node scripts/loadtest/run.mjs --target http://localhost:3000 --profile spike --max-mb 50
 */
import { writeFileSync } from 'node:fs';
import { ROUTES, buildPicker } from './routes.mjs';

// ---------------------------------------------------------------- arg parsing

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

const TARGET = String(args.target ?? 'http://localhost:3000').replace(/\/+$/, '');
const MAX_REQUESTS = Number(args['max-requests'] ?? 5000);
const MAX_BYTES = Number(args['max-mb'] ?? 200) * 1024 * 1024;
const TIMEOUT_MS = Number(args.timeout ?? 45_000);
const OUT = args.out ? String(args.out) : null;
const ONLY = args.only ? String(args.only).split(',') : null;

/**
 * Stage plans. Each stage holds `vus` concurrent virtual users for `sec`
 * seconds; the generator steps between stages without draining, so a ramp
 * reads as one continuous curve.
 */
const PROFILES = {
  // Is it alive and roughly how fast when nothing is contending?
  smoke: [{ vus: 1, sec: 20 }],
  // The main event: walk concurrency up until latency bends.
  ramp: [
    { vus: 2, sec: 30 },
    { vus: 5, sec: 30 },
    { vus: 10, sec: 30 },
    { vus: 20, sec: 30 },
    { vus: 40, sec: 30 },
    { vus: 80, sec: 30 },
  ],
  // What a front-page link on a big account looks like: no warm-up.
  spike: [
    { vus: 1, sec: 10 },
    { vus: 60, sec: 45 },
    { vus: 1, sec: 20 },
  ],
  // Do connections/memory leak when load is merely steady?
  soak: [{ vus: 8, sec: 600 }],
};

const PROFILE = String(args.profile ?? 'ramp');
const STAGES = args.vus
  ? [{ vus: Number(args.vus), sec: Number(args.sec ?? 60) }]
  : PROFILES[PROFILE];

if (!STAGES) {
  console.error(`Unknown profile "${PROFILE}". Options: ${Object.keys(PROFILES).join(', ')}`);
  process.exit(1);
}

const routes = ONLY ? ROUTES.filter((r) => ONLY.includes(r.name)) : ROUTES;
if (routes.length === 0) {
  console.error(`No routes matched --only ${args.only}`);
  process.exit(1);
}
const picker = buildPicker(routes);

// ------------------------------------------------------------------ collection

/** Per-route accumulators. Latencies are kept raw so percentiles are exact. */
const stats = new Map();
function bucket(name) {
  let b = stats.get(name);
  if (!b) {
    b = { name, latencies: [], ttfb: [], bytes: 0, status: new Map(), errors: new Map(), cache: new Map() };
    stats.set(name, b);
  }
  return b;
}

const totals = { requests: 0, bytes: 0, errors: 0, started: 0 };
/** Per-second throughput samples, so the report can show where the knee is. */
const timeline = [];
let currentStage = 0;
let aborted = null;
let running = true;

function tally(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

// -------------------------------------------------------------------- the load

async function hit(route) {
  const url = TARGET + route.path;
  const b = bucket(route.name);
  const t0 = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      signal: ac.signal,
      redirect: 'manual',
      headers: {
        // A realistic visitor already has a locale cookie, so the middleware's
        // Accept-Language negotiation doesn't run on most real requests.
        cookie: 'ts-locale=en',
        'user-agent': 'tsubaki-loadtest/1.0 (+internal capacity test)',
        'accept-language': 'en-US,en;q=0.9',
        accept: route.path.startsWith('/api/')
          ? 'application/json'
          : 'text/html,application/xhtml+xml',
      },
    });
    const ttfb = performance.now() - t0;

    // Read the body to completion — for a streamed RSC response, TTFB alone
    // hides the part where the page actually waits on the database.
    let bytes = 0;
    for await (const chunk of res.body ?? []) bytes += chunk.length;

    const total = performance.now() - t0;
    b.latencies.push(total);
    b.ttfb.push(ttfb);
    b.bytes += bytes;
    tally(b.status, res.status);
    tally(b.cache, res.headers.get('x-vercel-cache') ?? 'none');
    totals.bytes += bytes;
    if (res.status >= 400) totals.errors++;
  } catch (err) {
    const total = performance.now() - t0;
    b.latencies.push(total);
    const kind = err?.name === 'AbortError' ? `timeout>${TIMEOUT_MS}ms` : (err?.cause?.code ?? err?.code ?? err?.name ?? 'unknown');
    tally(b.errors, String(kind));
    totals.errors++;
  } finally {
    clearTimeout(timer);
    totals.requests++;
  }
}

/**
 * One virtual user: request, wait, repeat, until told to stop.
 *
 * A user whose index sits above the current stage's VU count parks instead of
 * exiting. That is how a step-DOWN works (the `spike` profile's recovery tail):
 * the pool only ever grows, and surplus users cost nothing but a pending timer.
 */
async function virtualUser(id) {
  // Stagger starts so N users don't fire their first request on the same tick.
  await sleep(Math.random() * 200);
  while (running) {
    if (totals.requests >= MAX_REQUESTS) { abort(`request budget (${MAX_REQUESTS}) reached`); return; }
    if (totals.bytes >= MAX_BYTES) { abort(`byte budget (${(MAX_BYTES / 1048576).toFixed(0)} MB) reached`); return; }
    if (id >= stageCap) { await sleep(100); continue; }
    const route = picker[(Math.random() * picker.length) | 0];
    await hit(route);
  }
}

function abort(reason) {
  if (!aborted) {
    aborted = reason;
    running = false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** VU count for the stage currently running; users indexed at or above it idle. */
let stageCap = 0;

// ------------------------------------------------------------------ orchestration

async function main() {
  console.log(`target      ${TARGET}`);
  console.log(`profile     ${args.vus ? `custom (${STAGES[0].vus} VUs × ${STAGES[0].sec}s)` : PROFILE}`);
  console.log(`routes      ${routes.length} (${routes.map((r) => r.name).join(', ')})`);
  console.log(`budgets     ${MAX_REQUESTS} requests / ${(MAX_BYTES / 1048576).toFixed(0)} MB / ${TIMEOUT_MS}ms per request`);
  console.log(`stages      ${STAGES.map((s) => `${s.vus}vu×${s.sec}s`).join(' → ')}`);
  console.log('');

  totals.started = Date.now();
  process.on('SIGINT', () => { abort('interrupted (SIGINT)'); });

  // Live throughput sampler — the per-second line is what makes a knee visible.
  let lastReq = 0, lastErr = 0;
  const sampler = setInterval(() => {
    const rps = totals.requests - lastReq;
    const errs = totals.errors - lastErr;
    lastReq = totals.requests;
    lastErr = totals.errors;
    const vus = STAGES[currentStage]?.vus ?? 0;
    timeline.push({ t: Math.round((Date.now() - totals.started) / 1000), vus, rps, errs });
    process.stdout.write(
      `  t=${String(Math.round((Date.now() - totals.started) / 1000)).padStart(4)}s  vus=${String(vus).padStart(3)}  ${String(rps).padStart(4)} req/s  ${errs ? `\x1b[31m${errs} err\x1b[0m` : '0 err'}  ${(totals.bytes / 1048576).toFixed(1)} MB\n`,
    );
  }, 1000);

  const pool = [];
  for (let s = 0; s < STAGES.length && !aborted; s++) {
    currentStage = s;
    const { vus, sec } = STAGES[s];
    // Grow the pool to the stage's VU count. Shrinking is not supported —
    // profiles that step down (spike) just idle the surplus users, which is
    // fine because a VU only exists as a pending promise.
    stageCap = vus;
    while (pool.length < vus) pool.push(virtualUser(pool.length));
    await sleep(sec * 1000);
  }

  running = false;
  clearInterval(sampler);
  await Promise.allSettled(pool);
  report();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// ---------------------------------------------------------------------- report

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[i];
}

function ms(n) {
  return n >= 1000 ? `${(n / 1000).toFixed(2)}s` : `${n.toFixed(0)}ms`;
}

function report() {
  const wall = (Date.now() - totals.started) / 1000;
  console.log('\n' + '='.repeat(96));
  console.log(`RESULT  ${TARGET}  ·  ${totals.requests} requests in ${wall.toFixed(0)}s  ·  ${(totals.requests / wall).toFixed(1)} req/s avg  ·  ${(totals.bytes / 1048576).toFixed(1)} MB`);
  if (aborted) console.log(`\x1b[33mABORTED: ${aborted}\x1b[0m`);
  console.log('='.repeat(96));

  const head = ['route', 'n', 'p50', 'p90', 'p95', 'p99', 'max', 'err', 'avg KB'];
  const rows = [];
  for (const b of [...stats.values()].sort((a, z) => z.latencies.length - a.latencies.length)) {
    const sorted = [...b.latencies].sort((a, z) => a - z);
    const errCount = [...b.errors.values()].reduce((a, z) => a + z, 0)
      + [...b.status.entries()].filter(([s]) => s >= 400).reduce((a, [, c]) => a + c, 0);
    rows.push([
      b.name,
      String(sorted.length),
      ms(pct(sorted, 50)),
      ms(pct(sorted, 90)),
      ms(pct(sorted, 95)),
      ms(pct(sorted, 99)),
      ms(sorted[sorted.length - 1] ?? 0),
      errCount ? `\x1b[31m${errCount}\x1b[0m` : '0',
      (b.bytes / Math.max(1, sorted.length) / 1024).toFixed(0),
    ]);
  }

  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => stripAnsi(r[i]).length)));
  const line = (cells) => cells.map((c, i) => pad(c, widths[i], i === 0)).join('  ');
  console.log('\n' + line(head));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) console.log(line(r));

  // Status + cache + error breakdown, but only the parts that carry signal.
  const allStatus = new Map(), allCache = new Map(), allErrors = new Map();
  for (const b of stats.values()) {
    for (const [k, v] of b.status) allStatus.set(k, (allStatus.get(k) ?? 0) + v);
    for (const [k, v] of b.cache) allCache.set(k, (allCache.get(k) ?? 0) + v);
    for (const [k, v] of b.errors) allErrors.set(k, (allErrors.get(k) ?? 0) + v);
  }
  console.log('\nstatus   ' + [...allStatus].sort().map(([k, v]) => `${k}:${v}`).join('  '));
  if ([...allCache.keys()].some((k) => k !== 'none')) {
    console.log('cdn      ' + [...allCache].sort().map(([k, v]) => `${k}:${v}`).join('  ') + '   (x-vercel-cache)');
  }
  if (allErrors.size) {
    console.log('\x1b[31merrors   ' + [...allErrors].sort((a, z) => z[1] - a[1]).map(([k, v]) => `${k}:${v}`).join('  ') + '\x1b[0m');
  }

  // Throughput-vs-concurrency table: the knee is where req/s stops rising.
  const byVu = new Map();
  for (const s of timeline) {
    let g = byVu.get(s.vus);
    if (!g) { g = { rps: [], errs: 0 }; byVu.set(s.vus, g); }
    g.rps.push(s.rps);
    g.errs += s.errs;
  }
  if (byVu.size > 1) {
    console.log('\nvus   sustained req/s   errors');
    for (const [vus, g] of [...byVu].sort((a, z) => a[0] - z[0])) {
      // Drop the first two samples of each step — they carry the previous
      // stage's in-flight requests and understate the new level.
      const steady = g.rps.slice(2);
      const avg = steady.reduce((a, z) => a + z, 0) / Math.max(1, steady.length);
      console.log(`${String(vus).padStart(3)}   ${avg.toFixed(1).padStart(14)}   ${String(g.errs).padStart(6)}`);
    }
  }

  if (OUT) {
    const json = {
      target: TARGET, profile: PROFILE, stages: STAGES, wallSeconds: wall, aborted,
      totals: { ...totals },
      timeline,
      routes: [...stats.values()].map((b) => {
        const sorted = [...b.latencies].sort((a, z) => a - z);
        return {
          name: b.name, n: sorted.length,
          p50: pct(sorted, 50), p90: pct(sorted, 90), p95: pct(sorted, 95), p99: pct(sorted, 99),
          max: sorted[sorted.length - 1] ?? 0,
          bytes: b.bytes,
          status: Object.fromEntries(b.status), errors: Object.fromEntries(b.errors),
          cache: Object.fromEntries(b.cache),
        };
      }),
    };
    writeFileSync(OUT, JSON.stringify(json, null, 2));
    console.log(`\nwrote ${OUT}`);
  }
  console.log('');
}

function stripAnsi(s) { return String(s).replace(/\x1b\[[0-9;]*m/g, ''); }
function pad(s, w, left) {
  const raw = stripAnsi(s);
  const padding = ' '.repeat(Math.max(0, w - raw.length));
  return left ? s + padding : padding + s;
}
