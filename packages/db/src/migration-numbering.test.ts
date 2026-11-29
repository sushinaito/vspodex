import { readdirSync } from 'node:fs';
import { expect, test } from 'vitest';

// Hand-applied SQL files carry their own numbers, and seven early prefixes were
// reused before anything checked. Those stay as they are; the guard is that no
// NEW prefix is ever shared (0058 was nearly claimed by two branches at once).
const LEGACY_SHARED_PREFIXES = new Set(['0004', '0010', '0019', '0022', '0024', '0032', '0033']);

test('hand-applied SQL migration numbers are unique beyond the legacy duplicates', () => {
  const byNumber = new Map<string, string[]>();
  for (const name of readdirSync(new URL('../migrations/', import.meta.url))) {
    const match = /^(\d{4})_.+\.sql$/.exec(name);
    if (!match) continue;
    const names = byNumber.get(match[1]!) ?? [];
    names.push(name);
    byNumber.set(match[1]!, names);
  }
  const shared = [...byNumber.entries()].filter(([, names]) => names.length > 1);
  expect(shared.filter(([prefix]) => !LEGACY_SHARED_PREFIXES.has(prefix))).toEqual([]);
  // Keep the allowlist honest: it must not grow stale or hide a fixed prefix.
  expect(new Set(shared.map(([prefix]) => prefix))).toEqual(LEGACY_SHARED_PREFIXES);
});
