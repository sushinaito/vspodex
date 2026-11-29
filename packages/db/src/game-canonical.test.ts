import { describe, it, expect } from 'vitest';
import {
  gameCanonicalKey,
  normalizeGameCanonical,
  resolveTopicSlug,
} from './topic';

describe('gameCanonicalKey', () => {
  it('ignores case, punctuation and spacing', () => {
    const k = gameCanonicalKey('R.E.P.O.');
    expect(gameCanonicalKey('R.E.P.O')).toBe(k);
    expect(gameCanonicalKey('REPO')).toBe(k);
    expect(gameCanonicalKey('repo')).toBe(k);
  });

  it('folds full-width characters and strips diacritics', () => {
    expect(gameCanonicalKey('ＰＵＢＧ')).toBe(gameCanonicalKey('PUBG'));
    expect(gameCanonicalKey('Pokémon')).toBe(gameCanonicalKey('Pokemon'));
    expect(gameCanonicalKey('Kyōki')).toBe(gameCanonicalKey('Kyoki'));
  });

  it('keeps genuinely different names apart', () => {
    expect(gameCanonicalKey('Splatoon 2')).not.toBe(gameCanonicalKey('Splatoon 3'));
    // the expansion is its own game, not a spelling of the base one
    expect(gameCanonicalKey('Monster Hunter World: Iceborne')).not.toBe(
      gameCanonicalKey('Monster Hunter: World'),
    );
  });
});

describe('normalizeGameCanonical — spelling drift', () => {
  it('collapses the VALORANT/Valorant split', () => {
    expect(normalizeGameCanonical('Valorant')).toBe('VALORANT');
    expect(normalizeGameCanonical('VALORANT')).toBe('VALORANT');
    // a spelling nobody has written yet still lands on the same key
    expect(normalizeGameCanonical('valorant')).toBe('VALORANT');
  });

  it('collapses punctuation drift', () => {
    expect(normalizeGameCanonical('R.E.P.O')).toBe('R.E.P.O.');
    expect(normalizeGameCanonical('REPO')).toBe('R.E.P.O.');
    expect(normalizeGameCanonical('NieR: Automata')).toBe('NieR:Automata');
    expect(normalizeGameCanonical('Ark: Survival Evolved')).toBe('ARK: Survival Evolved');
  });
});

describe('normalizeGameCanonical — distinct names for one game', () => {
  it('folds JP titles onto the English release name', () => {
    expect(normalizeGameCanonical('Judge Eyes')).toBe('Judgment');
    expect(normalizeGameCanonical('Paper Mario RPG')).toBe(
      'Paper Mario: The Thousand-Year Door',
    );
    expect(normalizeGameCanonical('8番のりば')).toBe('Platform 8');
    expect(normalizeGameCanonical('WASD トリの冒険')).toBe('WASD: The Adventure of Tori');
  });

  it('folds Pokémon Scarlet/Violet spellings onto the Twitch category name', () => {
    expect(normalizeGameCanonical('Pokémon Scarlet and Violet')).toBe(
      'Pokémon Scarlet/Violet',
    );
    expect(normalizeGameCanonical('Pokémon Scarlet/Violet')).toBe(
      'Pokémon Scarlet/Violet',
    );
    expect(normalizeGameCanonical('Pokemon Scarlet & Violet')).toBe(
      'Pokémon Scarlet/Violet',
    );
  });

  it('folds pre-rename titles onto the live game', () => {
    expect(normalizeGameCanonical("PlayerUnknown's Battlegrounds")).toBe(
      'PUBG: Battlegrounds',
    );
    expect(normalizeGameCanonical('Counter-Strike: Global Offensive')).toBe(
      'Counter-Strike 2',
    );
    expect(normalizeGameCanonical('Overwatch')).toBe('Overwatch 2');
    expect(normalizeGameCanonical('Call of Duty: Warzone 2.0')).toBe(
      'Call of Duty: Warzone',
    );
  });

  it('strips a hallucinated title prefix', () => {
    expect(normalizeGameCanonical('Dominex: Arkheron')).toBe('Arkheron');
  });

  it('keeps the Restored Edition separate from the base game', () => {
    expect(normalizeGameCanonical('Jigoku Sentou')).toBe('The Bathhouse');
    expect(normalizeGameCanonical('RE:地獄銭湯')).toBe('Jigoku Sento RE:');
  });
});

describe('normalizeGameCanonical — what it must NOT do', () => {
  it('passes an unknown game through untouched', () => {
    expect(normalizeGameCanonical('Stardew Valley')).toBe('Stardew Valley');
    expect(normalizeGameCanonical('Some Game Released Tomorrow')).toBe(
      'Some Game Released Tomorrow',
    );
  });

  it('leaves bare franchise names alone — they are per-stream ambiguous', () => {
    // "Pokémon" must not become a specific title; which one it meant is only
    // knowable from the stream.
    expect(normalizeGameCanonical('Pokémon')).toBe('Pokémon');
    expect(normalizeGameCanonical('Battlefield')).toBe('Battlefield');
    expect(normalizeGameCanonical('Resident Evil')).toBe('Resident Evil');
    expect(normalizeGameCanonical('Mario Kart')).toBe('Mario Kart');
  });

  it('leaves MAD TOWN a category of its own — it is a GTA RP event, not a game', () => {
    expect(normalizeGameCanonical('MADTOWN')).toBe('MAD TOWN');
    expect(normalizeGameCanonical('MAD TOWN')).toBe('MAD TOWN');
    expect(normalizeGameCanonical('Grand Theft Auto V')).toBe('Grand Theft Auto V');
  });

  it('does not fold a name whose meaning is ambiguous', () => {
    // "1.5+" may abbreviate the "HD 1.5 + 2.5 ReMIX" collection.
    expect(normalizeGameCanonical('Kingdom Hearts HD 1.5+ ReMIX')).toBe(
      'Kingdom Hearts HD 1.5+ ReMIX',
    );
    expect(normalizeGameCanonical('Kingdom Hearts HD 1.5 + 2.5 ReMIX')).toBe(
      'Kingdom Hearts HD 1.5 + 2.5 ReMIX',
    );
  });
});

describe('normalizeGameCanonical — contract', () => {
  it('returns null for absent or blank names', () => {
    expect(normalizeGameCanonical(null)).toBeNull();
    expect(normalizeGameCanonical(undefined)).toBeNull();
    expect(normalizeGameCanonical('')).toBeNull();
    expect(normalizeGameCanonical('   ')).toBeNull();
  });

  it('tidies whitespace on the way through', () => {
    expect(normalizeGameCanonical('  Stardew  Valley ')).toBe('Stardew Valley');
    expect(normalizeGameCanonical('  Valorant  ')).toBe('VALORANT');
  });

  it('is idempotent — the backfilled column is a fixed point', () => {
    for (const name of [
      'Valorant',
      'Judge Eyes',
      'Overwatch',
      'Dominex: Arkheron',
      'Stardew Valley',
      'RE:地獄銭湯',
    ]) {
      const once = normalizeGameCanonical(name)!;
      expect(normalizeGameCanonical(once)).toBe(once);
    }
  });

  it('does not change the topic slug a name resolves to', () => {
    // The backfill rewrites game_canonical only; resolved_topic_slug is
    // derived from it and must stay valid without a second repair pass.
    for (const name of [
      'Valorant',
      'VALORANT',
      'Rainbow Six Siege',
      'Counter-Strike',
      'Overwatch',
      'Splatoon 3',
    ]) {
      expect(resolveTopicSlug(normalizeGameCanonical(name))).toBe(resolveTopicSlug(name));
    }
  });
});

describe('normalizeGameCanonical — do-not-fold survives input tidying', () => {
  // Regression: the exclusion used to be matched against the raw argument,
  // before NFKC folding and whitespace tidying ran. Any spelling that only
  // differed by the things tidying removes walked past the exception and was
  // folded by the very alias it exists to block.
  const KH = 'Kingdom Hearts HD 1.5+ ReMIX';

  it('holds for the exact spelling', () => {
    expect(normalizeGameCanonical(KH)).toBe(KH);
  });

  it('holds through surrounding and doubled whitespace', () => {
    expect(normalizeGameCanonical(`  ${KH}  `)).toBe(KH);
    expect(normalizeGameCanonical('Kingdom Hearts HD  1.5+ ReMIX')).toBe(KH);
    expect(normalizeGameCanonical(`${KH}\n`)).toBe(KH);
  });

  it('holds through fullwidth characters NFKC folds', () => {
    // The fullwidth plus is exactly what NFKC exists to normalize, so this
    // is the case the raw-argument check was most certain to miss.
    expect(normalizeGameCanonical('Kingdom Hearts HD 1.5＋ ReMIX')).toBe(KH);
  });

  it('still folds the collection spelling it is meant to leave alone', () => {
    // Guard against "fix" by deleting the alias: the 1.5 ReMIX fold must
    // still happen for spellings that are not the excluded one.
    expect(normalizeGameCanonical('Kingdom Hearts HD 1.5 ReMIX')).toBe(
      'Kingdom Hearts HD 1.5 Remix',
    );
  });
});

describe('normalizeGameCanonical inherited keys', () => {
  it('keeps a name that matches only an inherited object key', () => {
    expect(normalizeGameCanonical('constructor')).toBe('constructor');
    expect(normalizeGameCanonical('toString')).toBe('toString');
  });
});
