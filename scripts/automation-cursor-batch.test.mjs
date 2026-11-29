import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderBatchPrompt } from './automation-cursor-batch.mjs';

test('batch prompt keeps the generated prompt in sync with its inherited review body', () => {
  const live = readFileSync(new URL('../docs/automations/grok-second-pass/LIVE.md',import.meta.url),'utf8');
  const rendered = renderBatchPrompt(live);
  assert.equal(readFileSync(new URL('../docs/automations/grok-second-pass/BATCH-LIVE.md',import.meta.url),'utf8'),rendered);
  assert.ok(rendered.endsWith(live.slice(live.indexOf('### 1. Load once'))));
});
test('fails closed if the source prompt structure changes', () => {
  assert.throws(() => renderBatchPrompt('different prompt'), /entry point/);
});
