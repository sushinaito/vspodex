#!/usr/bin/env bash
#
# Self-contained local Postgres for the Cloud Agent dev environment.
#
# The real project talks to Supabase Postgres over DATABASE_URL. A Cloud Agent
# VM has no Supabase project and no secrets, so this script stands up an
# equivalent Postgres *inside the VM* and applies the repo's migrations, giving
# the web app a real database to read/write against. It exists purely for local
# development — nothing here runs in CI or production.
#
# Why this is more than "initdb + run migrations":
#   * The schema was authored against Supabase, so migrations reference the
#     `anon` / `authenticated` / `service_role` roles and expect `pg_trgm` to
#     live in an `extensions` schema that is on the search_path. We create
#     those role + search_path shims.
#   * A couple of migrations (0032) REVOKE grants on `mlingo_get` / `mlingo_set`,
#     functions that only ever existed in prod (created ad-hoc via Supabase MCP,
#     never committed as migrations — see the header of 0032). We create no-op
#     stubs so a from-scratch apply succeeds. See docs/agent-context for the
#     "migration journal is known-broken; apply raw SQL by hand" background.
#
# Every step is idempotent: safe to run on a fresh VM, on a snapshot that
# already has the cluster, and on every boot.
#
# Subcommands:
#   provision  Install Postgres if missing, init the cluster, create the db,
#              apply any not-yet-recorded migrations, seed sample data (only
#              when empty), write local .env files. Leaves the server running.
#   start      Same as provision. A lost data dir after install must still
#              create roles, apply migrations, seed, and write env files.
#   wait       Block until the server accepts connections.
#   stop       Stop the server.
#   status     Print server status.
#   psql       Open psql against the dev database (extra args forwarded).
set -euo pipefail

PG_PORT="${TSUBAKI_PG_PORT:-5432}"
PG_DB="${TSUBAKI_PG_DB:-tsubaki}"
PGDATA="${TSUBAKI_PGDATA:-$HOME/.local/share/tsubaki-pg}"
SOCKET_DIR="/tmp"
LOG_FILE="${TSUBAKI_PG_LOG:-/tmp/tsubaki-pg.log}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MIGRATIONS_DIR="$REPO_ROOT/packages/db/migrations"
SEED_FILE="$REPO_ROOT/scripts/dev/seed-sample.sql"
# Per-file apply ledger. Existence of `stream` is NOT a proxy for "all
# migrations ran" — `stream` is created in 0000_initial.sql, so that check
# would skip every later file on a reused snapshot or a half-applied first run.
SCHEMA_MIGRATIONS_TABLE="_local_schema_migrations"
SUPERUSER_URL="postgresql://postgres@localhost:${PG_PORT}/postgres"
DB_URL="postgresql://postgres@localhost:${PG_PORT}/${PG_DB}"

log() { printf '\033[36m[local-db]\033[0m %s\n' "$*"; }

# When a real DATABASE_URL is injected (Cloud Agent secret pointing at Supabase),
# use it only with TSUBAKI_ALLOW_EXTERNAL_DB=1; ordinary previews stay local.
# A localhost/127.0.0.1 URL is our own dev default and does not count.
using_external_db() {
  [[ "${TSUBAKI_ALLOW_EXTERNAL_DB:-}" == "1" ]] || return 1
  [[ -n "${DATABASE_URL:-}" ]] || return 1
  case "$DATABASE_URL" in
    *localhost*|*127.0.0.1*) return 1 ;;
    *) return 0 ;;
  esac
}

pg_bin() {
  local dir
  for dir in "${TSUBAKI_PG_BIN:-}" /opt/homebrew/opt/postgresql@17/bin /usr/local/opt/postgresql@17/bin; do
    if [[ -n "$dir" && -x "$dir/pg_ctl" ]]; then
      printf '%s' "$dir"
      return 0
    fi
  done
  dir="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)"
  if [[ -z "$dir" ]]; then
    # Called via "$(pg_bin)" under set -e, so a bare `return 1` made stop/
    # status/wait exit silently. Say why. (ensure_installed probes this with
    # stderr discarded, so the message never shows on the install path.)
    echo "[local-db] No PostgreSQL found under /usr/lib/postgresql/*/bin. Run '$0 provision' (or 'start') to install it." >&2
    return 1
  fi
  printf '%s' "$dir"
}

# Use the same installation for server and client tools (Homebrew is keg-only).
psql() { "$(pg_bin)/psql" "$@"; }

ensure_installed() {
  if pg_bin >/dev/null 2>&1; then
    return 0
  fi
  if [[ "$(uname -s)" == "Darwin" ]]; then
    log "Install PostgreSQL 17 with Homebrew, or set TSUBAKI_PG_BIN to its bin directory." >&2
    return 1
  fi
  log "Installing PostgreSQL (apt)…"
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql postgresql-client >/dev/null
  log "PostgreSQL installed."
}

server_running() {
  local bin
  bin="$(pg_bin)"
  "$bin/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1
}

ensure_cluster() {
  local bin
  bin="$(pg_bin)"
  if [[ ! -f "$PGDATA/PG_VERSION" ]]; then
    log "Initializing cluster at ${PGDATA}…"
    mkdir -p "$PGDATA"
    "$bin/initdb" -D "$PGDATA" -U postgres --auth=trust >/tmp/tsubaki-initdb.log 2>&1
  fi
}

start_server() {
  local bin
  bin="$(pg_bin)"
  if server_running; then
    return 0
  fi
  # A snapshot/build can bake in a postmaster.pid from the process that was
  # running when the snapshot was taken. The backend is gone on a fresh boot,
  # so the stale pid only makes pg_ctl hesitate ("another server might be
  # running"). Clear it when no server is actually up.
  rm -f "$PGDATA/postmaster.pid"
  log "Starting Postgres on port ${PG_PORT}…"
  "$bin/pg_ctl" -D "$PGDATA" -l "$LOG_FILE" \
    -o "-p $PG_PORT -k $SOCKET_DIR -c listen_addresses=localhost" -w start
}

wait_ready() {
  local bin tries=0
  bin="$(pg_bin)"
  until "$bin/pg_isready" -h localhost -p "$PG_PORT" -q; do
    tries=$((tries + 1))
    if [[ $tries -gt 60 ]]; then
      log "Postgres did not become ready in time." >&2
      return 1
    fi
    sleep 1
  done
}

ensure_roles() {
  psql "$SUPERUSER_URL" -q -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE service_role NOLOGIN BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
SQL
}

ensure_database() {
  if ! psql "$SUPERUSER_URL" -tAc "SELECT 1 FROM pg_database WHERE datname='${PG_DB}'" | grep -q 1; then
    log "Creating database ${PG_DB}…"
    psql "$SUPERUSER_URL" -q -c "CREATE DATABASE ${PG_DB};"
  fi
  # Mirror Supabase's postgres-role search_path so the extensions schema resolves.
  psql "$SUPERUSER_URL" -q -c "ALTER DATABASE ${PG_DB} SET search_path TO \"\$user\", public, extensions;"
}

ensure_prod_only_stubs() {
  # Functions that only ever existed in prod; migration 0032 REVOKEs on them.
  psql "$DB_URL" -q -v ON_ERROR_STOP=1 <<'SQL'
CREATE OR REPLACE FUNCTION public.mlingo_get(text) RETURNS jsonb LANGUAGE sql AS $fn$ SELECT '{}'::jsonb $fn$;
CREATE OR REPLACE FUNCTION public.mlingo_set(text, jsonb, bigint) RETURNS void LANGUAGE sql AS $fn$ SELECT $fn$;
SQL
}

schema_present() {
  psql "$DB_URL" -tAc "SELECT to_regclass('public.stream') IS NOT NULL" 2>/dev/null | grep -q t
}

ensure_migration_table() {
  psql "$DB_URL" -q -v ON_ERROR_STOP=1 <<SQL
CREATE TABLE IF NOT EXISTS ${SCHEMA_MIGRATIONS_TABLE} (
  filename text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
SQL
}

migration_recorded() {
  local base="$1"
  psql "$DB_URL" -tAc "SELECT 1 FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE filename = '${base}'" | grep -q 1
}

record_migration() {
  local base="$1"
  psql "$DB_URL" -q -v ON_ERROR_STOP=1 \
    -c "INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (filename) VALUES ('${base}') ON CONFLICT DO NOTHING;"
}

# Files that use CREATE INDEX CONCURRENTLY cannot run inside a transaction
# (0006, 0010). Those files are written with IF NOT EXISTS, so a retry after
# a mid-file crash is safe. Everything else is applied in one transaction
# together with the ledger INSERT so a crash rolls the file back and the
# next provision retries it.
apply_one_migration() {
  local f="$1" base="$2"
  if grep -q 'CREATE INDEX CONCURRENTLY' "$f"; then
    psql "$DB_URL" -v ON_ERROR_STOP=1 -q -f "$f" || return 1
    record_migration "$base" || return 1
    return 0
  fi
  {
    echo "BEGIN;"
    # Keep the migration and its ledger entry in the same outer transaction.
    sed -E '/^(BEGIN|COMMIT);[[:space:]]*$/d' "$f"
    echo "INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (filename) VALUES ('${base}');"
    echo "COMMIT;"
  } | psql "$DB_URL" -v ON_ERROR_STOP=1 -q
}

apply_migrations() {
  ensure_prod_only_stubs
  psql "$DB_URL" -v ON_ERROR_STOP=1 -q -f "$REPO_ROOT/scripts/dev/auth-fixture.sql"
  ensure_migration_table

  local applied_count
  applied_count="$(psql "$DB_URL" -tAc "SELECT count(*) FROM ${SCHEMA_MIGRATIONS_TABLE}")"

  # Snapshots provisioned by the old "stream exists ⇒ skip everything" check
  # have a full schema and no ledger. Do NOT record every on-disk file as
  # applied — a snapshot created before the newest migrations would then
  # look current while the local schema is stale. Fail closed: wipe PGDATA
  # and re-provision, or populate the ledger from a known cutoff.
  if [[ "$applied_count" == "0" ]] && schema_present; then
    log "Refusing to baseline: public.stream exists but ${SCHEMA_MIGRATIONS_TABLE} is empty."
    log "Marking every on-disk migration as applied would skip files this snapshot never ran."
    log "Wipe PGDATA (${PGDATA}) and re-run '$0 provision', or insert known filenames into ${SCHEMA_MIGRATIONS_TABLE}."
    return 1
  fi

  local pending=0 f base
  for f in "$MIGRATIONS_DIR"/*.sql; do
    base="$(basename "$f")"
    if migration_recorded "$base"; then
      continue
    fi
    log "Applying ${base}…"
    if ! apply_one_migration "$f" "$base"; then
      log "FAILED at ${base} — file was not recorded. Re-run provision after fixing; already-applied files are kept." >&2
      return 1
    fi
    pending=$((pending + 1))
  done
  if [[ "$pending" -eq 0 ]]; then
    log "Schema up to date — no pending migrations."
  else
    log "Applied ${pending} new migration(s)."
  fi
}

seed_data() {
  local count
  count="$(psql "$DB_URL" -tAc "SELECT count(*) FROM channel" 2>/dev/null || echo 0)"
  if [[ "$count" != "0" ]]; then
    log "channel table not empty — skipping seed."
    return 0
  fi
  log "Seeding sample data…"
  psql "$DB_URL" -v ON_ERROR_STOP=1 -q -f "$SEED_FILE"
}

# Emit one KEY='value' line for a .env file. Single quotes, not double: both
# readers of these files (@next/env → dotenv for apps/web, Node's --env-file
# for apps/worker) take single-quoted content literally — no $VAR expansion,
# no backslash processing — so a DATABASE_URL whose password carries `"`, `$`
# or `\` survives intact, where the old KEY="value" form broke the file. A
# literal `'` has no portable escape in either parser, so refuse loudly rather
# than write a file that parses wrong.
env_line() {
  local key="$1" value="$2"
  if [[ "$value" == *"'"* ]]; then
    log "Refusing to write ${key}: value contains a single quote, which .env files cannot represent portably." >&2
    return 1
  fi
  printf "%s='%s'\n" "$key" "$value"
}

# Append KEY='value' only when the file is missing that key. Never overwrite
# a value the user (or a previous provision) already wrote.
ensure_env_key() {
  local file="$1" key="$2" value="$3"
  if [[ -f "$file" ]] && grep -qE "^${key}=" "$file"; then
    return 0
  fi
  if [[ ! -f "$file" ]]; then
    env_line "$key" "$value" >"$file"
  else
    { printf '\n'; env_line "$key" "$value"; } >>"$file"
  fi
}

write_env_files() {
  local web_env="$REPO_ROOT/apps/web/.env.local"
  local worker_env="$REPO_ROOT/apps/worker/.env"
  # Prefer injected Cloud Agent secrets when present; otherwise placeholders.
  # NEXT_PUBLIC_SUPABASE_* MUST exist even in DATABASE_URL-only (external) mode:
  # ViewerProvider constructs a browser Supabase client on every page and the
  # locked client throws if either value is absent.
  local supabase_url="${NEXT_PUBLIC_SUPABASE_URL:-https://placeholder.supabase.co}"
  local supabase_key="${NEXT_PUBLIC_SUPABASE_ANON_KEY:-sb_publishable_placeholder}"
  local app_db_url="${DATABASE_URL:-$DB_URL}"

  # .env files cannot represent a literal single quote (see env_line). Check
  # every injected value here, in a plain set -e context, BEFORE either file
  # is touched — a refusal inside the `{ … } > file` groups below would leave
  # a half-written file (and inside an `||` list set -e would not even fire).
  local kv
  for kv in "NEXT_PUBLIC_SUPABASE_URL=$supabase_url" \
            "NEXT_PUBLIC_SUPABASE_ANON_KEY=$supabase_key" \
            "DATABASE_URL=$app_db_url"; do
    env_line "${kv%%=*}" "${kv#*=}" >/dev/null
  done

  if [[ ! -f "$web_env" ]]; then
    log "Writing apps/web/.env.local (local dev defaults)…"
    # Injected values go through env_line (single-quoted); the fixed literals
    # are written verbatim. Separate commands, not $(...) inside one heredoc.
    {
      cat <<'EOF'
# Auto-generated by scripts/dev/local-db.sh for the Cloud Agent dev VM.
# NEXT_PUBLIC_SUPABASE_* may be placeholders: the home/channel/watch
# feeds read Postgres directly via DATABASE_URL. OAuth login needs real values.
EOF
      env_line NEXT_PUBLIC_SUPABASE_URL "$supabase_url"
      env_line NEXT_PUBLIC_SUPABASE_ANON_KEY "$supabase_key"
      env_line DATABASE_URL "$app_db_url"
      cat <<'EOF'
NEXT_PUBLIC_APP_URL="http://localhost:3000"
INTERNAL_API_SECRET="dev-internal-secret-not-used-locally-0000000000000000"
WEBSUB_SECRET="dev-websub-secret-not-used-locally-000000000000000000"
YOUTUBE_API_KEYS=""
EOF
    } >"$web_env"
  else
    ensure_env_key "$web_env" NEXT_PUBLIC_SUPABASE_URL "$supabase_url"
    ensure_env_key "$web_env" NEXT_PUBLIC_SUPABASE_ANON_KEY "$supabase_key"
    ensure_env_key "$web_env" DATABASE_URL "$app_db_url"
  fi
  if [[ ! -f "$worker_env" ]]; then
    log "Writing apps/worker/.env (local dev defaults)…"
    {
      cat <<'EOF'
# Auto-generated by scripts/dev/local-db.sh for the Cloud Agent dev VM.
# The worker connects via DATABASE_URL (local Postgres or an injected secret).
# Live polling additionally needs real YOUTUBE_API_KEYS / TWITCH_CLIENT_ID /
# TWITCH_CLIENT_SECRET — without them the poll loop cannot fetch streams.
EOF
      env_line DATABASE_URL "$app_db_url"
      cat <<'EOF'
YOUTUBE_API_KEYS=""
TWITCH_CLIENT_ID=""
TWITCH_CLIENT_SECRET=""
WEBSUB_SECRET="dev-websub-secret-not-used-locally-000000000000000000"
PUBLIC_APP_URL="http://localhost:3000"
INTERNAL_API_SECRET="dev-internal-secret-not-used-locally-0000000000000000"
POLL_BATCH_SIZE="20"
POLL_TICK_MS="5000"
STREAM_CLASSIFY_ENABLED="false"
EOF
    } >"$worker_env"
  else
    ensure_env_key "$worker_env" DATABASE_URL "$app_db_url"
  fi
}

provision() {
  if using_external_db; then
    log "External DATABASE_URL secret detected — using the real (Supabase) database; skipping local Postgres."
    write_env_files
    return 0
  fi
  # Ignore inherited hosted credentials when provisioning an ordinary preview.
  export DATABASE_URL="$DB_URL"
  ensure_installed
  ensure_cluster
  start_server
  wait_ready
  ensure_roles
  ensure_database
  apply_migrations
  seed_data
  write_env_files
  log "Local database ready at ${DB_URL}"
}

# Allow the migration regression tests to source the runner without provisioning.
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then return 0; fi

cmd="${1:-provision}"
case "$cmd" in
  provision) provision ;;
  start)     provision ;;
  wait)      if using_external_db; then log "External DATABASE_URL secret detected — skipping local Postgres wait."; else wait_ready; log "Postgres is accepting connections."; fi ;;
  stop)      bin="$(pg_bin)"; "$bin/pg_ctl" -D "$PGDATA" -w stop || true ;;
  status)    bin="$(pg_bin)"; "$bin/pg_ctl" -D "$PGDATA" status || true ;;
  psql)      shift; psql "$DB_URL" "$@" ;;
  *) echo "Usage: $0 {provision|start|wait|stop|status|psql}" >&2; exit 2 ;;
esac
