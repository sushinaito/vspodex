#!/usr/bin/env bash
# Disposable, loopback-only PostgreSQL. Never loads application env files.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v docker >/dev/null || { echo 'Docker is required for isolated PostgreSQL tests.' >&2; exit 1; }
name="tsukimi-pr-test-${GITHUB_RUN_ID:-$$}-${GITHUB_RUN_ATTEMPT:-1}"
log_capture_pid=""
log_capture_path=""
tls_fixture_dir=""
cleanup() {
  if [[ -n "$log_capture_pid" ]]; then kill "$log_capture_pid" 2>/dev/null || true; fi
  if [[ -n "$log_capture_path" ]]; then rm -f "$log_capture_path"; fi
  if [[ -n "$tls_fixture_dir" ]]; then rm -rf "$tls_fixture_dir"; fi
  docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
# Fixed test-only credentials; no production credentials are read or inherited.
docker run --detach --rm --name "$name" \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=test-only -e POSTGRES_DB=tsukimi_pr_test \
  -p 127.0.0.1:54329:5432 postgres:17 >/dev/null
ready=0
for _ in $(seq 1 30); do
  # The image's temporary init server is socket-only; wait for the final TCP listener.
  if docker exec "$name" pg_isready -h 127.0.0.1 -p 5432 -t 1 -U postgres -d tsukimi_pr_test >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
if [[ "$ready" != 1 ]]; then echo 'Disposable PostgreSQL did not become ready.' >&2; exit 1; fi
export TSUKIMI_TEST_DATABASE_URL='postgresql://postgres:test-only@127.0.0.1:54329/tsukimi_pr_test'
unset DATABASE_URL
# The restricted HTTPS reviewer tests require real verified TLS, including the
# exact loopback hostname. These keys and credentials exist only in this fixture.
tls_fixture_dir="$(mktemp -d -t tsukimi-postgres-tls.XXXXXX)"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$tls_fixture_dir/server.key" \
  -out "$tls_fixture_dir/server.crt" -days 1 -subj /CN=localhost \
  -addext 'subjectAltName=IP:127.0.0.1,DNS:localhost' >/dev/null 2>&1
docker cp "$tls_fixture_dir/server.key" "$name:/var/lib/postgresql/data/server.key" >/dev/null
docker cp "$tls_fixture_dir/server.crt" "$name:/var/lib/postgresql/data/server.crt" >/dev/null
docker exec -u root "$name" chown postgres:postgres /var/lib/postgresql/data/server.key /var/lib/postgresql/data/server.crt
docker exec -u root "$name" chmod 600 /var/lib/postgresql/data/server.key
docker exec "$name" psql -U postgres -d tsukimi_pr_test -c "ALTER SYSTEM SET ssl='on'" >/dev/null
docker exec "$name" psql -U postgres -d tsukimi_pr_test -c "SELECT pg_reload_conf()" >/dev/null
export TSUKIMI_TEST_POSTGRES_TLS=true
export TSUKIMI_TEST_POSTGRES_CA="$tls_fixture_dir/server.crt"
if command -v timeout >/dev/null; then
  timeout 120s pnpm --filter @tsukimi/db exec vitest run --config vitest.postgres.config.ts
  timeout 240s pnpm --filter web exec vitest run --config vitest.postgres.config.ts
  # The external-live flow suite again with migration 0118 installed.
  timeout 120s pnpm --filter web exec vitest run --config vitest.postgres-0118.config.ts
  timeout 120s pnpm --filter worker exec vitest run --config vitest.postgres.config.ts
else
  pnpm --filter @tsukimi/db exec vitest run --config vitest.postgres.config.ts
  pnpm --filter web exec vitest run --config vitest.postgres.config.ts
  pnpm --filter web exec vitest run --config vitest.postgres-0118.config.ts
  pnpm --filter worker exec vitest run --config vitest.postgres.config.ts
fi
log_capture_path="$(mktemp -t tsukimi-postgres-logs.XXXXXX)"
docker logs --follow "$name" >"$log_capture_path" 2>&1 &
log_capture_pid=$!
export TSUKIMI_TEST_POSTGRES_LOG="$log_capture_path"
# The one-off compactor uses the same disposable database and synthetic data.
node --test scripts/ops/chat-history-compact.postgres.integration.mjs
node --test scripts/ops/viewer-history-canary.postgres.integration.mjs
# Reuse this finite fixture/job; never start a hosted database or extra CI lane.
node --test scripts/ops/chatgpt-review-pull.postgres.integration.mjs
node --test scripts/ops/chatgpt-review-gateway-budget.postgres.integration.mjs
