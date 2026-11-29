import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = name => readFileSync(new URL(`../docs/automations/grok-second-pass/${name}`, import.meta.url), 'utf8');
const shared = text => text.split('<!-- permanent-live-workflow:v2 -->')[1]?.split('<!-- /permanent-live-workflow:v2 -->')[0];
for (const file of ['LIVE.md','SWEEP.md','BATCH-LIVE.md','GROK-BOT.md']) {
  test(`${file} installs exactly one copy of the shared permanent-page contract`, () => {
    const prompt=read(file);
    assert.equal(prompt.split('<!-- permanent-live-workflow:v2 -->').length,2);
    assert.equal(shared(prompt),shared(read('LIVE-DESTINATIONS.md')));
  });
}
