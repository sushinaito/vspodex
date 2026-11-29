import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./local-db.sh', import.meta.url));

// Bash disables errexit throughout a function used as an if condition.
// Invoke the runner in that same context and fail each psql call independently.
const harness = `
source "$1"
psql() {
  case " $* " in
    *" -f "*) echo migration; [[ "$failure" != migration ]] ;;
    *"INSERT INTO _local_schema_migrations"*) echo ledger; [[ "$failure" != ledger ]] ;;
    *) echo unexpected-psql-call; return 2 ;;
  esac
}
failure=$3
if ! apply_one_migration "$2" "0006_index.sql"; then exit 1; fi
`;

for (const [failure, expectedCalls, status] of [
  ['migration', ['migration'], 1],
  ['ledger', ['migration', 'ledger'], 1],
  ['none', ['migration', 'ledger'], 0],
]) {
  test(`concurrent index migration with ${failure} failure returns ${status}`, t => {
    const root = mkdtempSync(join(tmpdir(), 'local-db-index-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const sql = join(root, '0006_index.sql');
    writeFileSync(sql, 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON test_table (id);\n');
    const result = spawnSync('bash', ['-c', harness, 'migration-test', script, sql, failure], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.deepEqual(result.stdout.trim().split('\n'), expectedCalls);
  });
}
