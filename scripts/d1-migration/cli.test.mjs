import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createContract } from './transfer.mjs';
const cli=fileURLToPath(new URL('./cli.mjs',import.meta.url));
const catalog=fileURLToPath(new URL('./fixtures/application-catalog.json',import.meta.url));
const contract=createContract(JSON.parse(readFileSync(catalog,'utf8')));

test('offline CLI prepares private, bounded requests and never overwrites an existing artifact',()=>{
  const temp=mkdtempSync(join(tmpdir(),'d1-transfer-cli-'));
  const run=(...args)=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8'});
  try {
    const report=join(temp,'report.json');const inspect=run('inspect',catalog,report);
    assert.equal(inspect.status,0,inspect.stderr);assert.equal(JSON.parse(readFileSync(report)).tables.length,82);
    assert.equal(JSON.parse(readFileSync(report)).runtimeReady,false);
    const source=join(temp,'page.json'),output=join(temp,'chunk.json');
    const input={snapshotId:'synthetic',catalogHash:contract.hash,table:'public.youtube_quota_usage',sequence:0,previousHash:null,
      rows:[{usage_date:'2026-09-27',api_key_suffix:'fixture-value-private',units_used:'5',calls_count:'1',updated_at:'2026-09-27T12:00:00.123456Z'}]};
    writeFileSync(source,JSON.stringify(input),{mode:0o600});
    const prepared=run('prepare',catalog,source,output);assert.equal(prepared.status,0,prepared.stderr);
    assert.equal(statSync(output).mode&0o777,0o600);
    assert.equal(JSON.parse(readFileSync(output)).rowCount,1);
    assert.ok(!prepared.stdout.includes('fixture-value-private'));
    const original=readFileSync(output);assert.notEqual(run('prepare',catalog,source,output).status,0);
    assert.deepEqual(readFileSync(output),original);
    writeFileSync(source,Buffer.from([0x7b,0x22,0x61,0x22,0x3a,0x22,0xff,0x22,0x7d]));
    assert.notEqual(run('prepare',catalog,source,join(temp,'bad.json')).status,0);
    writeFileSync(source,'{"secret":"do-not-echo-this", BROKEN}');
    const malformed=run('prepare',catalog,source,join(temp,'bad-json.json'));
    assert.notEqual(malformed.status,0);assert.ok(!malformed.stderr.includes('do-not-echo-this'));
    writeFileSync(source,' '.repeat(2*1024*1024+1));
    assert.match(run('prepare',catalog,source,join(temp,'too-big.json')).stderr,/size|byte/i);
  } finally {rmSync(temp,{recursive:true,force:true});}
});
