import { describe, it, expect } from 'vitest';
import { aliasMatches, expandAliasesToTeams } from './groups';

describe('expandAliasesToTeams', () => {
  it('returns empty for empty / whitespace queries', () => {
    expect(expandAliasesToTeams('')).toEqual({ teamKeys: [], label: null });
    expect(expandAliasesToTeams('   ')).toEqual({ teamKeys: [], label: null });
  });

  it('returns empty for non-alias queries (no false positives)', () => {
    expect(expandAliasesToTeams('asdfqwer')).toEqual({ teamKeys: [], label: null });
    expect(expandAliasesToTeams('cattleya regina cup')).not.toEqual({
      teamKeys: [],
      label: null,
    });
    // A clearly-unrelated channel name shouldn't match.
    expect(expandAliasesToTeams('akari')).toEqual({ teamKeys: [], label: null });
  });

  it('expands `vspo` and its kana variants to all three VSpo sub-units', () => {
    const a = expandAliasesToTeams('vspo');
    expect(new Set(a.teamKeys)).toEqual(new Set(['LVG', 'IBG', 'CRG']));
    expect(a.label).toBe('VSpo!');

    const b = expandAliasesToTeams('ぶいすぽ');
    expect(new Set(b.teamKeys)).toEqual(new Set(['LVG', 'IBG', 'CRG']));
  });

  it('is case-insensitive', () => {
    expect(expandAliasesToTeams('VSPO').teamKeys.length).toBeGreaterThan(0);
    expect(expandAliasesToTeams('VsPo').teamKeys.length).toBeGreaterThan(0);
    expect(expandAliasesToTeams('Cattleya').teamKeys).toContain('CRG');
  });

  it('matches sub-unit names', () => {
    expect(expandAliasesToTeams('cattleya').teamKeys).toEqual(['CRG']);
    expect(expandAliasesToTeams('lupinus').teamKeys).toEqual(['LVG']);
    expect(expandAliasesToTeams('iris black').teamKeys).toEqual(['IBG']);
  });

  it('expands dormant agency keys (no DB rows today, but the path is wired)', () => {
    const holo = expandAliasesToTeams('hololive');
    expect(holo.teamKeys).toContain('hololive');
    expect(holo.label).toBe('hololive');

    const niji = expandAliasesToTeams('にじさんじ');
    expect(niji.teamKeys).toContain('nijisanji');
  });

  it('does not fire on 1-2 char latin queries (avoid false positives mid-typing)', () => {
    // A user typing the first letters of a channel name shouldn't get
    // an agency expansion. With matching restricted to exact equality
    // and alias-as-substring-of-query, short Latin queries like "v" /
    // "ho" no longer leak into VSpo / hololive — they're neither an
    // exact alias nor long enough to contain one.
    expect(expandAliasesToTeams('v').teamKeys).toEqual([]);
    expect(expandAliasesToTeams('ho').teamKeys).toEqual([]);
    expect(expandAliasesToTeams('iv').teamKeys).toEqual([]);
  });

  it('allows exact short alias matches (CJK aliases are intentionally short)', () => {
    expect(expandAliasesToTeams('にじ').teamKeys).toContain('nijisanji');
    expect(expandAliasesToTeams('ホロ').teamKeys).toContain('hololive');
  });

  it('does not fire on generic words embedded in multi-word aliases', () => {
    // Regression: pre-fix, `aliasMatches` did bidirectional substring
    // matching, so `q=games` matched `'lupinus virtual games'` and
    // `q=virtual` matched `'virtual esports'`. That returned every LVG
    // channel (or every VSpo channel) under an "agency" banner for a
    // generic word the user didn't intend as an agency shortcut. Now
    // only the alias-as-substring-of-query direction fires, so a
    // generic word strictly shorter than the alias never matches.
    expect(aliasMatches('games', 'lupinus virtual games')).toBe(false);
    expect(aliasMatches('virtual', 'virtual esports')).toBe(false);

    // Real alias hits must still work after the fix. Spec called these
    // out as `aliasMatches('vspo', 'vspo!')` — the curated alias is
    // actually `'vspo'` (the `!` is in the label `'VSpo!'`, not the
    // alias text), so we assert against the alias as it appears in
    // `GROUP_ALIASES`. The end-to-end `expandAliasesToTeams` checks
    // already cover the label-display case.
    expect(aliasMatches('vspo', 'vspo')).toBe(true);
    expect(aliasMatches('nijisanji', 'nijisanji')).toBe(true);

    // End-to-end view: `/search?q=games` and `/search?q=virtual` must
    // not surface an agency expansion at all.
    expect(expandAliasesToTeams('games')).toEqual({ teamKeys: [], label: null });
    expect(expandAliasesToTeams('virtual')).toEqual({ teamKeys: [], label: null });

    // Real alias hits still expand end-to-end.
    expect(expandAliasesToTeams('vspo').label).toBe('VSpo!');
    expect(expandAliasesToTeams('nijisanji').teamKeys).toContain('nijisanji');
  });
});
