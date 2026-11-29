import assert from 'node:assert/strict';
import test from 'node:test';
import { LoadBudget } from './budget.mjs';

test('requests are reserved before response completion', () => {
  const budget = new LoadBudget(1, 10);
  assert.equal(budget.takeRequest(), true);
  assert.equal(budget.takeRequest(), false);
});

test('concurrent bodies share a hard read limit and unused reservations are released', async () => {
  const budget = new LoadBudget(5, 10);
  const counts = [];
  let exhausted = 0;
  const bodies = await Promise.all(['abc', 'def', 'ghijklmnop'].map(async text => (await fetch('data:,' + text)).body));
  await Promise.all(bodies.map(body => budget.readBody(body, n => counts.push(n), () => exhausted++)));
  assert.equal(counts.reduce((sum, n) => sum + n, 0), 10);
  assert.equal(exhausted, 1);
  assert.equal(budget.takeRequest(), false);
});

test('invalid limits cannot disable admission', () => {
  for (const invalid of [0, -1, NaN, Infinity, 1.5]) {
    assert.throws(() => new LoadBudget(invalid, 100));
    assert.throws(() => new LoadBudget(100, invalid));
  }
});
