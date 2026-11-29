import { afterEach, describe, it, expect, vi } from 'vitest';
import { expandGameQuery, normalizeSearchText, GAME_ALIASES } from './game-aliases';

describe('normalizeSearchText', () => {
  it('folds hiragana onto katakana', () => {
    expect(normalizeSearchText('もんはん')).toBe(normalizeSearchText('モンハン'));
    expect(normalizeSearchText('えぺ')).toBe(normalizeSearchText('エペ'));
  });

  it('folds half-width katakana and full-width latin via NFKC', () => {
    expect(normalizeSearchText('ﾓﾝﾊﾝ')).toBe(normalizeSearchText('モンハン'));
    expect(normalizeSearchText('ＡＰＥＸ')).toBe('apex');
  });

  it('lower-cases and trims', () => {
    expect(normalizeSearchText('  ApEx  ')).toBe('apex');
  });

  it('leaves kanji alone', () => {
    expect(normalizeSearchText('原神')).toBe('原神');
  });
});

describe('expandGameQuery', () => {
  it('resolves a katakana abbreviation to the English canonical name', () => {
    expect(expandGameQuery('モンハン')).toContain('Monster Hunter');
    expect(expandGameQuery('エペ')).toContain('Apex Legends');
    expect(expandGameQuery('あつ森')).toContain('Animal Crossing');
  });

  it('resolves the hiragana spelling identically', () => {
    expect(expandGameQuery('もんはん')).toEqual(expandGameQuery('モンハン'));
  });

  it('resolves kanji and romaji forms', () => {
    expect(expandGameQuery('原神')).toContain('Genshin Impact');
    expect(expandGameQuery('jantama')).toContain('Mahjong Soul');
    expect(expandGameQuery('dbd')).toContain('Dead by Daylight');
  });

  it('fires when the alias is inside a longer query', () => {
    // The series alias still resolves out of a full title.
    expect(expandGameQuery('モンハンワイルズ')).toContain('Monster Hunter');
  });

  it('fires on a prefix of the alias, for mid-typing autocomplete', () => {
    expect(expandGameQuery('モンハ')).toContain('Monster Hunter');
    expect(expandGameQuery('ap')).toContain('Apex Legends');
  });

  it('ignores queries shorter than two characters', () => {
    expect(expandGameQuery('モ')).toEqual([]);
    expect(expandGameQuery('a')).toEqual([]);
    expect(expandGameQuery('')).toEqual([]);
  });

  it('returns an empty list for a query that denotes no game', () => {
    // A talent name must not be dragged into a game filter.
    expect(expandGameQuery('花芽すみれ')).toEqual([]);
    expect(expandGameQuery('zatsudan')).toEqual([]);
  });

  it('deduplicates when several aliases of one entry match', () => {
    const out = expandGameQuery('apex');
    expect(out.filter((c) => c === 'Apex Legends')).toHaveLength(1);
  });
});

describe('GAME_ALIASES table hygiene', () => {
  it('has no alias shorter than two characters after normalisation', () => {
    // A one-character alias would match a large slice of the corpus; the
    // expansion floor would silently drop it, so catch it at authoring time.
    const short = GAME_ALIASES.flatMap((e) =>
      e.aliases.filter((a) => normalizeSearchText(a).length < 2).map((a) => `${e.canonical}:${a}`),
    );
    expect(short).toEqual([]);
  });

  it('does not let one alias resolve to several unrelated series', () => {
    // An alias shared across entries makes the query ambiguous and silently
    // widens every search that uses it.
    const owners = new Map<string, string[]>();
    for (const e of GAME_ALIASES) {
      for (const a of e.aliases) {
        const k = normalizeSearchText(a);
        owners.set(k, [...(owners.get(k) ?? []), e.canonical]);
      }
    }
    const shared = [...owners.entries()].filter(([, v]) => v.length > 1);
    expect(shared).toEqual([]);
  });
});

// Sentry JAVASCRIPT-NEXTJS-13: some Android WebViews have no usable ICU data
// and throw from `String.prototype.normalize`. The alias table is built at
// module load and the header search imports it on every page, so the throw
// must not escape.
describe('a runtime whose String.prototype.normalize throws', () => {
  const breakNormalize = () =>
    vi.spyOn(String.prototype, 'normalize').mockImplementation(() => {
      throw new TypeError('Internal error. Icu error.');
    });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('still loads the module and builds the alias table', async () => {
    vi.resetModules();
    const normalize = breakNormalize();
    const loaded = await import('./game-aliases');
    expect(normalize).toHaveBeenCalled();
    expect(loaded.expandGameQuery('モンハン')).toContain('Monster Hunter');
    expect(loaded.expandGameQuery('apex')).toContain('Apex Legends');
  });

  it('keeps the folding that does not need ICU', () => {
    breakNormalize();
    expect(normalizeSearchText('  ApEx  ')).toBe('apex');
    expect(normalizeSearchText('もんはん')).toBe('モンハン');
    // Width folding is what NFKC provided; without it the text passes through.
    expect(normalizeSearchText('ＡＰＥＸ')).toBe('ａｐｅｘ');
  });
});
