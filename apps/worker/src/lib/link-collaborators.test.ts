import { describe, expect, it } from 'vitest';
import type { SqlExecutor } from '@tsukimi/db';
import { hasAnchoredSubstring, verifyCollaboratorMatch } from './link-collaborators';

/**
 * Walks a drizzle `sql\`...\`` template's `queryChunks` tree and returns the
 * concatenation of every embedded literal string — enough to recognise which
 * lane a statement belongs to and to assert on its clauses.
 */
function flattenSqlText(query: unknown): string {
  const out: string[] = [];
  const visit = (node: unknown): void => {
    if (node == null) return;
    if (typeof node === 'string') {
      out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      if (Array.isArray(obj.value)) {
        for (const v of obj.value) {
          if (typeof v === 'string') out.push(v);
        }
      }
      if (Array.isArray(obj.queryChunks)) visit(obj.queryChunks);
    }
  };
  visit(query);
  return out.join('');
}

const isExternalSubstringLane = (text: string) =>
  text.includes('FROM external_streamer es') && text.includes('position(lower(');

/**
 * Executor that answers the external substring lane with `rows` (in the
 * order given — deliberately NOT the order the real ORDER BY would produce,
 * so the JS-side preference is what's under test) and every other lane
 * with nothing, which walks verifyCollaboratorMatch past the roster
 * trigram step and into the external substring step.
 */
function externalSubstringExecutor(rows: unknown[]) {
  const statements: string[] = [];
  const dbi: SqlExecutor = {
    execute: (query) => {
      const text = flattenSqlText(query);
      statements.push(text);
      return Promise.resolve(isExternalSubstringLane(text) ? rows : []);
    },
  };
  return { dbi, statements };
}

const ANCHORED = {
  id: 'ext-anchored',
  display_name: 'KamitoCh',
  raw_name: null,
  aliases: null,
};
const EXACT = {
  id: 'ext-exact',
  display_name: ' Kamito ',
  raw_name: null,
  aliases: ['かみと'],
};

/**
 * Every case below is a real row observed in production on 2026-09-01 — the
 * "rejects" all produced a wrong collaborator chip on a live watch page, and
 * the "accepts" are matches the same lane resolves correctly today.
 */
describe('hasAnchoredSubstring', () => {
  it.each([
    ['Astel', 'EliaStellaria'],
    ['Kine', 'sakakiness'],
    ['Kira', 'akiradayooooo'],
    ['kumi', 'MiuAkumiya'],
    ['cosa', 'robocosan'],
    ['Leon', 'SarugakuLeonJr'],
    ['rion', 'mariamarionette'],
  ])('rejects unanchored ASCII infix %s in %s', (needle, hay) => {
    expect(hasAnchoredSubstring(needle, hay)).toBe(false);
  });

  it.each([
    ['k4sen', 'zzxk4sen'], // suffix
    ['wokka', 'sprwokka'], // suffix
    ['crow', 'Vantacrow Bringer'], // suffix of a token
    ['Abaddon', 'AbaddonCh'], // prefix
    ['Hysteria', 'HysteriaCh'], // prefix
    ['1tappy', '1TAPPYTHEWORLD'], // prefix
    ['Francisco', 'franciscoow'], // prefix
    ['Kamito', '-kamitochannel-2486'], // non-alphanumeric on the left
    ['La+ Darknesss', 'La+ Darknesss'], // exact, regex metacharacters intact
    ['dtto.', 'dtto. (dttodot)'], // exact, trailing dot
  ])('accepts anchored ASCII match %s in %s', (needle, hay) => {
    expect(hasAnchoredSubstring(needle, hay)).toBe(true);
  });

  it.each([
    ['ノリアキ', '鈴木ノリアキ (Suzuki Noriaki)'],
    ['胡桃', '胡桃のあ'],
    ['もか', '甘結もか / Amayui Moka'],
  ])('keeps plain containment for non-ASCII %s in %s', (needle, hay) => {
    expect(hasAnchoredSubstring(needle, hay)).toBe(true);
  });

  it('scans past an unanchored hit to find an anchored one later', () => {
    // "reid" sits mid-word in "shirayukireid" but is anchored in the alias tail.
    expect(hasAnchoredSubstring('reid', 'xxreidyy reid')).toBe(true);
  });

  it('is case-insensitive on both sides', () => {
    expect(hasAnchoredSubstring('SHAKA', 'SHAKA (fps_shaka)')).toBe(true);
    expect(hasAnchoredSubstring('ASTEL', 'eliastellaria')).toBe(false);
  });

  it('returns false for an empty needle', () => {
    expect(hasAnchoredSubstring('', 'anything')).toBe(false);
  });
});

describe('external substring lane: exact beats anchored', () => {
  it('picks the exact-name row even when an anchored row sorts ahead of it', async () => {
    // Pre-fix the lane returned the first anchored row in id order, so a
    // "KamitoCh" handle with a smaller uuid won over the row that IS Kamito.
    const { dbi } = externalSubstringExecutor([ANCHORED, EXACT]);
    const match = await verifyCollaboratorMatch(dbi, 'Kamito', null, null);
    expect(match).toEqual({ kind: 'external', externalStreamerId: EXACT.id, score: 1.0 });
  });

  it('matches exact case-insensitively and trimmed on any field, aliases included', async () => {
    const aliasExact = { ...EXACT, id: 'ext-alias', display_name: 'Someone Else', aliases: ['  KAMITO'] };
    const { dbi } = externalSubstringExecutor([ANCHORED, aliasExact]);
    const match = await verifyCollaboratorMatch(dbi, 'kamito', null, null);
    expect(match).toEqual({ kind: 'external', externalStreamerId: aliasExact.id, score: 1.0 });
  });

  it('falls back to the first anchored row when nothing is exact', async () => {
    const { dbi } = externalSubstringExecutor([ANCHORED]);
    const match = await verifyCollaboratorMatch(dbi, 'Kamito', null, null);
    expect(match).toEqual({ kind: 'external', externalStreamerId: ANCHORED.id, score: 1.0 });
  });

  it('still rejects a candidate page that only contains unanchored infix hits', async () => {
    const infix = { id: 'ext-infix', display_name: 'eliastellaria', raw_name: null, aliases: null };
    const { dbi } = externalSubstringExecutor([infix]);
    // Falls through to the external trigram lane, which our executor answers empty.
    expect(await verifyCollaboratorMatch(dbi, 'Astel', null, null)).toBeNull();
  });

  it('orders the SQL so exact matches survive the LIMIT', async () => {
    const { dbi, statements } = externalSubstringExecutor([]);
    await verifyCollaboratorMatch(dbi, 'Kamito', null, null);
    const lane = statements.find(isExternalSubstringLane);
    expect(lane).toBeDefined();
    // Exact-match flag first (NULL-safe, so a NULL display_name can't sort
    // ahead of a real hit under DESC), then id for determinism, then LIMIT.
    expect(lane).toMatch(
      /ORDER BY COALESCE\(\s*lower\(btrim\(es\.display_name\)\) = lower\(btrim\([\s\S]*?\) DESC,\s*es\.id\s*LIMIT 20/,
    );
  });
});
