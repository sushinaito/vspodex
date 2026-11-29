#!/usr/bin/env python3
"""Execute the reviewed Twitch statement verbatim; credentials never enter argv.

JSON on stdin: {"mode":"batch"|"scheduled", "evidence":{...SQL fields...},
               "batch_id":"...", "owner_id":"..."} (UUIDs only for batch).
No claim, evidence research, retry, role switch or batch finish is performed here.
Exit 0 means one applied row; 3 means zero rows/deferred; 1 means failure.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
from urllib.parse import parse_qs, unquote, urlparse
from uuid import UUID


def prepare(request, database_url):
    mode = request.get('mode')
    if mode not in ('batch', 'scheduled'):
        raise ValueError('mode must be batch or scheduled')
    evidence = request.get('evidence')
    if not isinstance(evidence, dict):
        raise ValueError('evidence must be an object')
    encoded = json.dumps(evidence, separators=(',', ':'), ensure_ascii=False)
    if len(encoded.encode()) > 8192:
        raise ValueError('evidence exceeds 8 KiB')
    role = 'cursor_batch_reviewer' if mode == 'batch' else 'grok_second_pass'
    url = urlparse(database_url)
    if url.scheme not in ('postgres', 'postgresql') or not url.hostname or not url.username or not url.path.strip('/'):
        raise ValueError('DATABASE_URL is invalid')
    if unquote(url.username).split('.')[0] != role:
        raise ValueError('DATABASE_URL role does not match mode')
    # Libpq variables, never a URL/password in the process arguments.
    env = os.environ.copy()
    env.update(PGHOST=url.hostname, PGPORT=str(url.port or 5432),
               PGUSER=unquote(url.username), PGPASSWORD=unquote(url.password or ''),
               PGDATABASE=url.path.lstrip('/'), PGCONNECT_TIMEOUT='10',
               PGSSLMODE=parse_qs(url.query).get('sslmode', ['require'])[0])
    args = ['psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1',
            '-v', 'evidence=' + encoded, '-v', 'expected_role=' + role]
    statement = Path(__file__).with_suffix('.sql').read_text()
    if statement.count('$1::jsonb') != 1:
        raise ValueError('unexpected reviewed SQL parameter contract')
    # psql quotes this JSON as a SQL literal. SQL braces and dollar quotes are
    # never processed by Python formatting or substituted with provider text.
    statement = statement.replace('$1::jsonb', ":'evidence'::jsonb")
    prefix = r"""BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='1s';
SET LOCAL idle_in_transaction_session_timeout='5s';
SELECT 1 / CASE WHEN current_user=:'expected_role' THEN 1 ELSE 0 END AS role_guard \gset
"""
    if mode == 'batch':
        batch = str(UUID(request['batch_id']))
        owner = str(UUID(request['owner_id']))
        args += ['-v', 'batch_id=' + batch, '-v', 'owner_id=' + owner]
        prefix += r"""SELECT set_config('tsukimi.cursor_batch_id',:'batch_id',true) AS batch_guard,
 set_config('tsukimi.cursor_owner_id',:'owner_id',true) AS owner_guard \gset
SELECT cardinality(cursor_review.assert_owner()) AS scope_guard \gset
"""
    return args, env, prefix + statement + '\nCOMMIT;\n'


def main():
    request = json.loads(sys.stdin.buffer.read(16385))
    args, env, statement = prepare(request, os.environ.get('DATABASE_URL', ''))
    result = subprocess.run(args, input=statement, env=env, capture_output=True,
                            text=True, timeout=20)
    if result.returncode:
        # No provider text, credential or raw SQL in the error receipt.
        print(json.dumps({'status': 'error', 'applied': 0, 'psqlExit': result.returncode}))
        return 1
    rows = [line for line in result.stdout.splitlines() if line.strip()]
    if len(rows) > 1:
        raise ValueError('unexpected upsert result count')
    print(json.dumps({'status': 'applied' if rows else 'deferred',
                      'applied': len(rows), 'row': rows[0] if rows else None}))
    return 0 if rows else 3


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, KeyError, OSError, subprocess.TimeoutExpired):
        print(json.dumps({'status': 'error', 'applied': 0, 'reason': 'invalid input, unavailable client or timed-out execution'}))
        sys.exit(1)
