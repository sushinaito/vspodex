#!/usr/bin/env bash
# Local fixture recovery only. Never reads DATABASE_URL or contacts a provider.
set -euo pipefail
umask 077
root="$(cd "$(dirname "$0")/../.." && pwd)"
bin="${TSUBAKI_PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}"
drill="$(mktemp -d /tmp/tsubaki-recovery.XXXXXX)"
export PGHOST="$drill" PGPORT=55439 PGUSER=postgres
unset PGDATABASE PGSERVICE PGSERVICEFILE PGOPTIONS
cleanup() {
  "$bin/pg_ctl" -D "$drill/data" -m fast -w stop >/dev/null 2>&1 || true
  echo "Local evidence retained at $drill (synthetic data only)."
}
trap cleanup EXIT
"$bin/initdb" -D "$drill/data" -U postgres --auth=trust >"$drill/init.log"
"$bin/pg_ctl" -D "$drill/data" -l "$drill/server.log" \
  -o "-k $drill -p $PGPORT -c listen_addresses=''" -w start >/dev/null
"$bin/psql" -X -d postgres -v ON_ERROR_STOP=1 -q <<'SQL'
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE DATABASE source;
CREATE DATABASE restored;
ALTER DATABASE source SET search_path TO public, extensions;
ALTER DATABASE restored SET search_path TO public, extensions;
SQL
# Same documented production-only shims as scripts/dev/local-db.sh.
"$bin/psql" -X -d source -v ON_ERROR_STOP=1 -q <<'SQL'
CREATE FUNCTION public.mlingo_get(text) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
CREATE FUNCTION public.mlingo_set(text, jsonb, bigint) RETURNS void LANGUAGE sql AS $$ SELECT $$;
SQL
"$bin/psql" -X -d source -v ON_ERROR_STOP=1 -q -f "$root/scripts/dev/auth-fixture.sql"
for file in "$root"/packages/db/migrations/*.sql; do
  echo "Applying $(basename "$file")" >>"$drill/migrations.log"
  "$bin/psql" -X -d source -v ON_ERROR_STOP=1 -q -f "$file" >>"$drill/migrations.log" 2>&1
done
"$bin/psql" -X -d source -v ON_ERROR_STOP=1 -q -f "$root/scripts/dev/seed-sample.sql"
"$bin/psql" -X -d source -v ON_ERROR_STOP=1 -q -f "$root/scripts/release/recovery-fixture.sql"
started=$SECONDS
"$bin/pg_dump" -d source --format=custom --file="$drill/fixture.dump"
"$bin/pg_restore" -d restored --exit-on-error --single-transaction "$drill/fixture.dump"
for db in source restored; do
  "$bin/psql" -X -d "$db" -v ON_ERROR_STOP=1 -q -f "$root/scripts/release/recovery-verify.sql"
  # Every public table, including JSON cue payloads and timestamps; deterministic
  # order avoids physical row-order differences after a restore.
  "$bin/psql" -X -d "$db" -v ON_ERROR_STOP=1 -At <<'SQL' >"$drill/$db.rows"
SELECT format('SELECT %L, count(*), md5(coalesce(string_agg(to_jsonb(t)::text, E''\n'' ORDER BY to_jsonb(t)::text), '''')) FROM public.%I t;', tablename, tablename)
FROM pg_tables WHERE schemaname='public' ORDER BY tablename
\gexec
SQL
done
diff -u "$drill/source.rows" "$drill/restored.rows"
echo "PASS: all public table row hashes match; fixtures, constraints and private-table grants verified."
echo "Fixture dump + restore + verification: $((SECONDS-started)) seconds. This is not a production RTO."
echo "No production data, Auth identities, Storage objects or provider configuration were backed up."
