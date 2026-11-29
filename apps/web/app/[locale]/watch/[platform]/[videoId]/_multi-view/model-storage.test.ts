// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { readLayout, writeLayout } from './model';

afterEach(() => localStorage.clear());

it('stamps each saved layout with the time it was written', () => {
  const before = Date.now();
  writeLayout('host', { selectedItems: [{ kind: 'stream', candidateId: 'a' }] });
  const savedAt = readLayout('host').savedAt!;
  expect(savedAt).toBeGreaterThanOrEqual(before);
  expect(savedAt).toBeLessThanOrEqual(Date.now());
});

it('reads layouts saved before the stamp existed without one', () => {
  localStorage.setItem('multi-view:layout:host', JSON.stringify({ selectedItems: [{ kind: 'stream', candidateId: 'a' }] }));
  expect(readLayout('host')).not.toHaveProperty('savedAt');
});
