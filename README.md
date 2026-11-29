# VspoDex

![VspoDex stream, schedule and clip dashboard](apps/web/public/brand/og-en.png)

An unofficial fan site for the VTuber group VSPO!. It brings together streams across
YouTube and Twitch, with schedules, collab detection, a 9-pane multiview, clips from reviewed channels, a music player and hourly news, in four languages (繁體中文, 简体中文,
English, 日本語).

**Live:** [www.vspodex.app](https://www.vspodex.app)

I have designed and operated VspoDex since April 2026, using coding agents for much of the implementation. I chose the architecture, evaluated the classifier, and managed the production database cutover.
This repository is a public snapshot of the production code. See
[What's not in this repository](#whats-not-in-this-repository).

## Architecture

```mermaid
flowchart LR
  viewer([Viewer]) --> edge

  subgraph cf [Cloudflare]
    edge["Next.js 16 on Workers<br/>(OpenNext, edge response cache)"]
    d1[("D1<br/>app · news · usage · search budget")]
    r2[("R2<br/>subtitle objects · media")]
    edge --> d1
    edge --> r2
  end

  edge -. OAuth .-> auth["Supabase Auth<br/>(Google · Discord)"]

  subgraph render [Render]
    daemon["apps/worker daemon<br/>polling · WebSub · chat · LLM jobs"]
  end

  daemon -- "signed HTTP bridge<br/>/api/internal/d1" --> edge
  yt[YouTube] -- Data API --> daemon
  yt -- WebSub push --> edge
  tw[Twitch Helix] --> daemon
  daemon --> llm["Claude Haiku (primary)<br/>Gemini Flash-Lite (fallback)"]
```

- **`apps/web`**: Next.js 16 App Router, deployed to Cloudflare Workers with
  OpenNext. Public routes live under `app/[locale]/`; signed-in routes (favorites,
  history, notes, playlists, admin) live under `app/(account)/`.
- **`apps/worker`**: one long-running Node daemon on Render. It polls YouTube and
  Twitch, processes WebSub events received by the web app, ingests live chat, and runs the LLM
  classifier, the AI reviewer and daily jobs. The same binary also exposes one-shot
  CLI commands (`apps/worker/src/index.ts`).
- **`packages/db`**: Drizzle schema, 120 hand-written SQL migrations and the D1
  access layer, including the signed remote protocol the worker uses to reach D1.
- **`packages/platform`**: shared YouTube and Twitch adapters behind one
  `PlatformAdapter` interface.

### Platform data and deployment

YouTube Data API v3 and Twitch Helix supply stream metadata. Optional live-chat ingestion uses Masterchat and YouTube’s undocumented chat interface. It is off unless an operator enables `ENABLE_CHAT_INGEST`. Operators should confirm that their use is permitted by the platform and expect this integration to change. Clip discovery looks for source links and permission numbers, then queues channels for review. An individual clip can lack a permission number.

[`render.yaml`](render.yaml) is a PostgreSQL example. The D1 deployment in the diagram requires a provisioned web Worker and an imported D1 database. Set `WORKER_DATABASE_BACKEND=d1`, point `D1_WORKER_URL` to your Worker’s `/api/internal/d1`, and supply the matching `D1_WORKER_SECRET`, `D1_WORKER_NAMESPACE` and `D1_IMPORT_SNAPSHOT_ID`. Set `YOUTUBE_DAILY_QUOTA_LIMIT` on both the web and worker to the daily grant approved for their shared YouTube API project. The public deployment examples use 10,000 units.

## Engineering highlights

**LLMs in production, on a budget.** Every new stream is classified (game, collab,
watch party, music, chat…) from its title, description and thumbnail with
structured output. Claude Haiku is the primary model and Gemini Flash-Lite the
fallback. A database-backed request ledger caps paid calls per day, retries
included. Billing and auth failures pause a model instead of hammering it, and a
refusal falls through to the other model once.
See [`apps/worker/src/lib/classify/`](apps/worker/src/lib/classify/) and the
[model-swap case study](docs/case-study-classifier.md): 42 of 52 production streams
agreed with the previous model at $0.0036 a call. Moving `reasoning` to the front
of the output schema raised agreement on watch parties from 2 of 12 to 10 of 12.

**An AI reviewer that can only write through guards.** When streams are scheduled
or go live, one Claude conversation reviews them together. It checks the stream
type, confirms or repairs collaborator tags, and looks up unknown guests with web
search. It can change data only through a narrow set of validated correction
tools with optimistic revision checks, never raw SQL. An hourly audit returns
findings as structured output. See
[`apps/worker/src/review/`](apps/worker/src/review/). The production prompts and
policies for the legacy reviewer are in [`docs/automations/`](docs/automations/).
That mode checks their SHA-256 manifest before loading them. The instant
reviewer ships its system prompt in the worker build and reserves its estimated
cost in D1 before each paid request. For an existing D1 installation, generate
the additive schema with `node scripts/d1-migration/review-recheck-schema.mjs file review-spend.sql`
and apply the SQL to the reviewer's database. Enable the updated reviewer at the
start of a UTC day. The old reviewer kept that day's spending in memory.

**Quota as a design constraint.** The service manages its API and database usage with:
- a persisted ledger for the daily YouTube Data API quota;
- WebSub push instead of blind polling;
- a rows-read budget and per-IP limits on D1 search
  ([`cloudflare/search-budget.ts`](apps/web/cloudflare/search-budget.ts));
- an audited edge cache for public pages
  ([`cloudflare/response-cache.mjs`](apps/web/cloudflare/response-cache.mjs)).

**A live database migration.** Production moved from Supabase PostgreSQL to
Cloudflare D1 in October 2026. The cutover was gated on parity
suites that run the same writers against both backends in local `workerd`
([`scripts/d1-migration/`](scripts/d1-migration/)).

**Tests as the safety net.** About 730 test files: Vitest for the app and worker,
`node:test` for scripts, Miniflare/`workerd` tests for Worker code, and PGlite or
real PostgreSQL for SQL writers. CI runs typecheck, lint, tests and production
builds for code and runtime-policy changes ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

**Development and release process.** Most changes were written with
Claude Code and Cursor agents under explicit gates: risk-routed AI code review
with an independent verification pass, CI, staging-first releases and a
quota-impact check on every change. See
[docs/building-with-agents.md](docs/building-with-agents.md).

## Running locally

The local demo uses PostgreSQL, sample channels and synthetic streams. On Linux or
macOS, install Node 22 or newer, pnpm 9.15.0 and PostgreSQL 17 with its client
tools. The database helper recognizes Debian's versioned PostgreSQL installation
and Homebrew's `postgresql@17`. Set `TSUBAKI_PG_BIN` for another installation.

```bash
corepack enable pnpm
pnpm install --frozen-lockfile
bash scripts/dev/local-db.sh provision
pnpm dev
```

Open [the English home page](http://localhost:3000/en) and look for Tokino Sora's
“Sunday Night Singing” stream. Sample video IDs render the schedule and watch
pages. Playback needs a real stream, and sign-in needs Supabase Auth. The helper
creates a loopback database on port 5432, applies migrations, seeds an empty
channel table and writes local environment files. Stop the demo with Ctrl+C and
`bash scripts/dev/local-db.sh stop`.

| Command | What it does |
| --- | --- |
| `pnpm typecheck` | TypeScript across the workspace |
| `pnpm lint` | ESLint |
| `pnpm test` | Workspace Vitest suites plus script tests |
| `pnpm test:d1` | D1 migration and parity tests using local Cloudflare Workers and database fixtures |
| `pnpm test:postgres` | PostgreSQL writer integration tests (needs Docker) |
| `pnpm build:ci` | Production builds of web and worker, including the Cloudflare bundle, with placeholder env |
| `pnpm worker:dev <command>` | Run a worker subcommand in watch mode (needs `apps/worker/.env`) |

Running the whole system needs your own Cloudflare, Supabase, YouTube, Twitch and
model API accounts. Resource IDs in `apps/web/wrangler.jsonc` are placeholders.

## What's not in this repository

The production repository is private. This snapshot leaves out:
- operational runbooks, incident notes and quota dashboards;
- firewall rules and the Cloudflare/Render account configuration;
- the subtitle generation pipeline (the site only displays published subtitle files);
- review evidence, coding-agent configuration and the commit history.

Comments sometimes refer to runbooks under `docs/` that weren't published.

## License

Code is released under the [MIT License](LICENSE).

VspoDex is an unofficial fan project and is not affiliated with VSPO! or its
operator. VSPO! names and streamer content belong to their owners. I designed the VspoDex brand. The six category-cover illustrations were generated with an image model from my briefs. Stream thumbnails and other creator material belong to their respective owners.
