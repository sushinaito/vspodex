import { describe, it, expect } from 'vitest';
import {
  shouldDropCollaboratorName,
  isHostOwnHandle,
  hasApprovedPairPrecedent,
  hasTextualSupport,
} from './collaborator-filters';

describe('shouldDropCollaboratorName', () => {
  it('drops Japanese common words mistaken for names', () => {
    expect(shouldDropCollaboratorName('ふるぱ')).toBe(true);
    expect(shouldDropCollaboratorName('先輩方')).toBe(true);
    expect(shouldDropCollaboratorName('先輩')).toBe(true);
    expect(shouldDropCollaboratorName('みんな')).toBe(true);
  });

  it('drops scrim / team-tag tokens', () => {
    expect(shouldDropCollaboratorName('CC')).toBe(true);
    expect(shouldDropCollaboratorName('cc')).toBe(true);
    expect(shouldDropCollaboratorName('LTK')).toBe(true);
    expect(shouldDropCollaboratorName('CR')).toBe(true);
  });

  it('drops known VSpoEN credit-block handles regardless of @ prefix', () => {
    expect(shouldDropCollaboratorName('neko_pushio')).toBe(true);
    expect(shouldDropCollaboratorName('@neko_pushio')).toBe(true);
    expect(shouldDropCollaboratorName('shirasawakazane')).toBe(true);
    expect(shouldDropCollaboratorName('ShirasawaKazane')).toBe(true);
    expect(shouldDropCollaboratorName('@8bitfrog')).toBe(true);
    expect(shouldDropCollaboratorName('toge612')).toBe(true);
    expect(shouldDropCollaboratorName('DSmile9')).toBe(true);
  });

  it('preserves names that look adjacent but are real collaborators', () => {
    // "CR.VanilLa" should NOT match the bare "cr" token — the dot makes it a
    // compound name handled by the matcher.
    expect(shouldDropCollaboratorName('CR.VanilLa')).toBe(false);
    // "ありさか" is a name, not a stopword.
    expect(shouldDropCollaboratorName('ありさか')).toBe(false);
    // "k4sen" is a real streamer.
    expect(shouldDropCollaboratorName('k4sen')).toBe(false);
    // VSpo / external roster names should always pass through.
    expect(shouldDropCollaboratorName('花芽すみれ')).toBe(false);
    expect(shouldDropCollaboratorName('Asumi Sena')).toBe(false);
  });

  it('drops empty / whitespace-only input', () => {
    expect(shouldDropCollaboratorName('')).toBe(true);
    expect(shouldDropCollaboratorName('   ')).toBe(true);
  });

  it('allows test-supplied extra stopwords / credit-block entries', () => {
    expect(
      shouldDropCollaboratorName('custom-noise', {
        extraStopwords: new Set(['custom-noise']),
      }),
    ).toBe(true);
    expect(
      shouldDropCollaboratorName('@some_illustrator', {
        extraCreditBlock: new Set(['some_illustrator']),
      }),
    ).toBe(true);
  });
});

describe('isHostOwnHandle', () => {
  it('drops the host\'s own platform handle when extracted as a collab', () => {
    const hostHandles = new Set(['sena_asumi', 'asumi_sena_2nd']);
    expect(isHostOwnHandle('sena_asumi', hostHandles)).toBe(true);
    expect(isHostOwnHandle('@sena_asumi', hostHandles)).toBe(true);
    expect(isHostOwnHandle('SENA_ASUMI', hostHandles)).toBe(true);
  });

  it('does NOT drop a different person whose handle happens to be in the description', () => {
    const hostHandles = new Set(['sena_asumi']);
    expect(isHostOwnHandle('uruhaichinose', hostHandles)).toBe(false);
    expect(isHostOwnHandle('花芽すみれ', hostHandles)).toBe(false);
  });

  it('returns false when the host has no registered handles', () => {
    expect(isHostOwnHandle('anything', new Set())).toBe(false);
  });
});

describe('hasApprovedPairPrecedent', () => {
  it('grants precedent when the same raw_name was previously approved for the row', () => {
    expect(hasApprovedPairPrecedent(['かみと'], 'かみと')).toBe(true);
    expect(hasApprovedPairPrecedent(['Kamito', 'かみと'], 'かみと')).toBe(true);
  });

  it('grants precedent across honorific variants of the same name', () => {
    // "とおこちゃん" normalizes to "とおこ" — a precedent set under either
    // form covers the other.
    expect(hasApprovedPairPrecedent(['とおこ'], 'とおこちゃん')).toBe(true);
    expect(hasApprovedPairPrecedent(['とおこちゃん'], 'とおこ')).toBe(true);
  });

  it('denies precedent when only a DIFFERENT name was approved for the row', () => {
    // The 2026-06-11 regression: "戌亥とこ" being approved for Inui Toko
    // must never grant "とおこ" (a different person) auto-approval.
    expect(hasApprovedPairPrecedent(['戌亥とこ'], 'とおこ')).toBe(false);
    expect(hasApprovedPairPrecedent(['Inui Toko', 'とこ'], 'とおこ')).toBe(false);
  });

  it('denies precedent with no approved history or an empty name', () => {
    expect(hasApprovedPairPrecedent([], 'とおこ')).toBe(false);
    expect(hasApprovedPairPrecedent(['とおこ'], '')).toBe(false);
    expect(hasApprovedPairPrecedent(['とおこ'], '   ')).toBe(false);
  });

  it('compares case-insensitively with @ stripped, like the matcher does', () => {
    expect(hasApprovedPairPrecedent(['@K4sen'], 'k4sen')).toBe(true);
  });
});

describe('hasTextualSupport', () => {
  // The 2026-07-28 regression, verbatim: 甘結もか's VCR RUST description named
  // べに and ひなの; the classifier emitted うるか, which hit an exact alias on
  // CR uruka's external row and auto-approved.
  const MOKA_DESC =
    '【VCR RUST】本当に初心者です本日お邪魔します【 ぶいすぽっ！甘結もか 】\n' +
    'べにせんぱいが先生してくれます　感謝　感謝\n' +
    'ひなの先輩も色々教えてくださってありがとうございます感謝 感謝';

  it('rejects a JP-script name that appears nowhere in the text', () => {
    expect(hasTextualSupport('うるか', MOKA_DESC)).toBe(false);
  });

  it('accepts the JP-script names the text actually contains', () => {
    expect(hasTextualSupport('べに', MOKA_DESC)).toBe(true);
    expect(hasTextualSupport('ひなの', MOKA_DESC)).toBe(true);
  });

  it('accepts a name whose honorific-stripped stem is in the text', () => {
    // rawName carries the honorific, text carries it too — the stem matches.
    expect(hasTextualSupport('べにせんぱい', MOKA_DESC)).toBe(true);
    expect(hasTextualSupport('ひなの先輩', MOKA_DESC)).toBe(true);
  });

  it('does NOT treat a shared leading syllable as support', () => {
    // Bucket A of the audit: text says うるは (一ノ瀬うるは), model emitted うるか.
    expect(hasTextualSupport('うるか', '【APEX】ひなべにとぺやる【ぶいすぽ/一ノ瀬うるは】')).toBe(
      false,
    );
  });

  it('exempts romaji — JP→romaji rendering is the legitimate common case', () => {
    // ~41% of approved collabs are this shape: kana in the text, romaji emitted.
    expect(hasTextualSupport('uruka', '【APEX】コラボ w/うるか【ぶいすぽっ！/紫宮るな】')).toBe(
      true,
    );
    expect(hasTextualSupport('Hinano Tachibana', MOKA_DESC)).toBe(true);
  });

  it('matches romaji and mixed names case-insensitively', () => {
    expect(hasTextualSupport('k4sen', 'today w/ K4SEN')).toBe(true);
  });

  it('treats an empty or whitespace-only name as unsupported', () => {
    expect(hasTextualSupport('', MOKA_DESC)).toBe(false);
    expect(hasTextualSupport('   ', MOKA_DESC)).toBe(false);
  });

  it('finds kanji names in the text', () => {
    expect(hasTextualSupport('八雲べに', 'w/八雲べに、橘ひなの')).toBe(true);
    expect(hasTextualSupport('胡桃のあ', 'w/八雲べに、橘ひなの')).toBe(false);
  });
});
