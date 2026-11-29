import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(`../docs/automations/grok-second-pass/${name}`, import.meta.url), 'utf8');
for (const name of ['LIVE.md', 'SWEEP.md', 'BATCH-LIVE.md']) {
  test(`${name} installs the tested conditional Twitch write`, () => {
    const prompt = read(name);
    const embedded = prompt.split('<!-- twitch-live-upsert:start -->\n```sql\n')[1]?.split('\n```\n<!-- twitch-live-upsert:end -->')[0];
    assert.equal(embedded, read('twitch-live-upsert.sql').trimEnd());
  });
  test(`${name} preserves the shared bounded Helix credential flow`, () => {
    const section = (text) => text.split('<!-- twitch-helix:start -->')[1]?.split('<!-- twitch-helix:end -->')[0]?.trim();
    assert.equal(section(read(name)), section(read('TWITCH-HELIX.md')));
  });
}
test('Grok runtime executes the same tested conditional SQL as Cursor', () => {
  const source = readFileSync(new URL('../apps/worker/src/review/twitch-live-sql.ts',import.meta.url),'utf8');
  assert.equal(source.split('String.raw`')[1].split('`;')[0],read('twitch-live-upsert.sql').trimEnd());
});

test('Cursor helper preserves SQL regexes and binds provider text outside the statement', () => {
  const result = spawnSync('python3', ['-c', String.raw`
import importlib.util
from pathlib import Path
p=Path('docs/automations/grok-second-pass/twitch-live-upsert.py')
spec=importlib.util.spec_from_file_location('writer',p)
writer=importlib.util.module_from_spec(spec);spec.loader.exec_module(writer)
payload={"mode":"scheduled","evidence":{"title":"$ev$'; SELECT dangerous(); -- {1,32}","handle":"valid_handle"}}
args,env,statement=writer.prepare(payload,'postgresql://grok_second_pass:fixture-password@127.0.0.1/test')
assert "^[0-9]{1,32}$" in statement and "{{1,32}}" not in statement
assert "jsonb_to_record(:'evidence'::jsonb)" in statement
assert payload['evidence']['title'] not in statement
assert 'fixture-password' not in ' '.join(args)
assert env['PGPASSWORD']=='fixture-password'
assert 'BEGIN;' in statement and statement.endswith('COMMIT;\n')
payload.update(mode='batch',batch_id='11111111-1111-4111-8111-111111111111',owner_id='22222222-2222-4222-8222-222222222222')
args,env,statement=writer.prepare(payload,'postgresql://cursor_batch_reviewer:fixture-password@127.0.0.1/test')
assert 'cursor_review.assert_owner()' in statement
assert 'tsukimi.cursor_batch_id' in statement and 'tsukimi.cursor_owner_id' in statement
try:
 writer.prepare(payload,'postgresql://postgres@127.0.0.1/test')
 raise AssertionError('broad role accepted')
except ValueError:pass
print('static SQL, quoted JSON, exact role and batch guard verified')
`], { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});


test('Cursor helper reports zero rows and execution failures without claiming success', () => {
  const result = spawnSync('python3', ['-c', String.raw`
import importlib.util, io, json, os, subprocess
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch
p=Path('docs/automations/grok-second-pass/twitch-live-upsert.py')
spec=importlib.util.spec_from_file_location('writer',p)
writer=importlib.util.module_from_spec(spec);spec.loader.exec_module(writer)
request=json.dumps({'mode':'scheduled','evidence':{}}).encode()
class Input:
 def __init__(self): self.buffer=io.BytesIO(request)
for code,stdout,expected,status in [(0,'',3,'deferred'),(0,'fixture-row\n',0,'applied'),(1,'',1,'error')]:
 output=io.StringIO()
 response=subprocess.CompletedProcess([],code,stdout,'private-provider-error')
 with patch.dict(os.environ,{'DATABASE_URL':'postgresql://grok_second_pass:fixture-password@127.0.0.1/test'}), patch.object(writer.sys,'stdin',Input()), patch.object(writer.subprocess,'run',return_value=response), redirect_stdout(output):
  assert writer.main()==expected
 receipt=json.loads(output.getvalue())
 assert receipt['status']==status and receipt['applied']==(1 if status=='applied' else 0)
 assert 'fixture-password' not in output.getvalue() and 'private-provider-error' not in output.getvalue()
print('applied, zero-row and error receipts verified')
`], { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
