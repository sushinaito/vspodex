# Load testing tsubaki

Zero-dependency load generator. `node scripts/loadtest/run.mjs` or `pnpm loadtest`.

## Read this before pointing it at production

This app has no CDN absorption layer (see "Findings" below), so **every request
the generator sends becomes a Vercel function invocation and a potential
Supabase read**. Two things make that riskier than a normal load test:

1. **Supabase egress on this project has no grace period left.** The next
   billing cycle that crosses 5 GB restricts the project immediately rather
   than warning. A careless run is a billing event.
2. **Postgres `max_connections` is 60 and the worker already holds ~25 at
   idle.** There is no separate staging database — the thing you would be
   stressing is the thing production depends on, right now.

Hence the hard budgets, which abort the run regardless of the stage plan:

| flag             | default | what it caps                    |
| ---------------- | ------- | ------------------------------- |
| `--max-requests` | 5000    | total requests sent             |
| `--max-mb`       | 200     | total response bytes downloaded |
| `--timeout`      | 45000   | per-request ms before abort     |

Always pass budgets you have actually thought about. Start smaller than feels
necessary — the failure mode here is not a slow test, it is a restricted
database.

## Usage

```
pnpm loadtest --target https://tsubaki-sable.vercel.app --profile smoke --max-requests 50 --max-mb 15
```

| flag        | meaning                                                        |
| ----------- | -------------------------------------------------------------- |
| `--target`  | base URL (default `http://localhost:3000`)                      |
| `--profile` | `smoke` \| `ramp` \| `spike` \| `soak`                          |
| `--vus`     | fixed virtual users; with `--sec`, overrides `--profile`        |
| `--only`    | comma-separated route names from `routes.mjs`                   |
| `--out`     | write the full result as JSON to this path                      |

Profiles:

- **smoke** — 1 VU × 20s. Baseline latency with nothing contending.
- **ramp** — 2 → 5 → 10 → 20 → 40 → 80 VUs, 30s each. Finds the knee.
- **spike** — 1 → 60 → 1. What a link from a large account looks like.
- **soak** — 8 VUs × 10min. Surfaces connection/memory leaks that a ramp misses.

The generator is **closed-model**: N virtual users each wait for their own
response before issuing the next request. Offered load therefore self-throttles
once the server slows, so you find the knee instead of driving past it into an
outage. An open-model (fixed RPS) generator would keep piling on after the
database starts queueing — wrong tool for a shared free-tier Postgres.

## Reading the output

- **`cdn` line** — the `x-vercel-cache` distribution. `MISS` on everything means
  the CDN is absorbing nothing and your ceiling is function + DB capacity.
- **`vus → sustained req/s` table** — the knee is the VU level where req/s stops
  rising. Past it, added concurrency only adds latency.
- **`errors` line** — `CONNECT_TIMEOUT` / `EAUTHTIMEOUT` mean Supavisor is
  refusing new connections, i.e. you found the pooler ceiling, not the app's.

Pair a run with before/after snapshots so DB cost is attributable:

```sql
SELECT now(), (SELECT count(*) FROM pg_stat_activity) AS conns,
       (SELECT sum(calls) FROM pg_stat_statements) AS calls,
       (SELECT sum(rows)  FROM pg_stat_statements) AS rows;
```

## Findings (2026-08-21, production)

Measured with single requests, before any load was applied:

- Every route returns `cache-control: private, no-cache, no-store` and
  `x-vercel-cache: MISS`. **CDN absorption is 0%.**
- Root cause: `app/layout.tsx` awaits `getSession()` and `cookies()`, which
  forces every route dynamic; the pages then declare `force-dynamic` to stop
  Next throwing, and Next emits `no-store`.
- The code assumes otherwise. `app/watch/[platform]/[videoId]/page.tsx` says
  "the CDN absorbs steady-state traffic via the per-route s-maxage that the
  response sets implicitly" — there is no s-maxage on the response. The
  `middleware.ts` matcher also excludes `watch/` and `api/stream/` specifically
  to permit CDN caching that never happens.
- Baseline latency at **one** user: home 326ms p50, watch 1.31s TTFB / 1.87s
  total, search 847ms. Payloads 106-145 KB, none of them cached.

`maxDuration = 40` on the watch page exists because renders were already being
killed by Supavisor connect stalls at today's traffic — the failure mode a load
test would go looking for is already occurring in production.
