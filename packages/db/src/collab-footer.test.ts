import { describe, expect, it } from 'vitest';
import {
  chipTokenMatches,
  collabHaystack,
  hasRosterFooterPattern,
  type ChipTokenBearer,
} from './collab-footer';

/**
 * Modelled on the real LVG roster — the chip tokens that actually land in the
 * lookup for the four Lupinus Virtual Games members, plus the two genuine
 * collaborators on the stream under test and one unrelated channel.
 */
const ROSTER: ChipTokenBearer[] = [
  { channelId: 'ch-toto', chipTokens: ['kogara-toto', '小雀とと', 'とと', '@totokogara'] },
  {
    channelId: 'ch-nazuna',
    chipTokens: ['kaga-nazuna', '花芽なずな', 'なずな', 'nazunakaga', '@nazunakaga'],
  },
  { channelId: 'ch-sumire', chipTokens: ['kaga-sumire', '花芽すみれ', 'すみれ'] },
  { channelId: 'ch-uruha', chipTokens: ['ichinose-uruha', '一ノ瀬うるは', 'うるは'] },
  { channelId: 'ch-yuuhi', chipTokens: ['sendo-yuuhi', 'ゆうひ', '@sendoyuuhi'] },
  { channelId: 'ch-chise', chipTokens: ['tatsumaki-chise', '龍巻ちせ', 'ちせ', '@chise_tatsumaki'] },
  { channelId: 'ch-unrelated', chipTokens: ['unrelated-talent', '無関係'] },
];

/**
 * Toto's LoL collab (youtube odstVoOcFhc, 2026-07-30) — the stream that
 * exposed the ungated Source C in the multi-view suggest banner. The title
 * names the four real participants; the description is her permanent LVG
 * footer, which names Nazuna / Sumire / Uruha on every broadcast she does.
 */
const TOTO_LOL_TITLE =
  '【 LoL 】LoLクラシックとやらをやるのです w/ゆうひちゃん、ちせちゃん、ぽんさん、カツディオンさん【 ぶいすぽ / 小雀とと 】';
const TOTO_LVG_FOOTER = `@SendoYuuhi @Chise_Tatsumaki @yutapongo @katsudion

はじめまして✨ぶいすぽっ！の小雀ととです☺

▷Lupinus Virtual Games
花芽すみれ👾💤
『 https://twitter.com/sumire_kaga 』
花芽なずな🍣
『 https://twitter.com/nazuna_kaga 』
小雀とと🔫🐥
『 https://twitter.com/toto_kogara 』
一ノ瀬うるは🌠
『 https://twitter.com/uruha_ichinose 』
`;

describe('hasRosterFooterPattern', () => {
  it('flags the LVG footer from the description owner’s POV', () => {
    // Toto's own tokens are excluded; なずな / すみれ / うるは remain = 3.
    expect(hasRosterFooterPattern(TOTO_LVG_FOOTER, 'ch-toto', ROSTER)).toBe(true);
  });

  it('accepts a channelId-keyed Map as well as an iterable', () => {
    const asMap = new Map(ROSTER.map((r) => [r.channelId, r]));
    expect(hasRosterFooterPattern(TOTO_LVG_FOOTER, 'ch-toto', asMap)).toBe(true);
  });

  it('does not flag a real two-person collab description', () => {
    const desc = '今日は @SendoYuuhi ちゃんとコラボです！よろしくお願いします。';
    expect(hasRosterFooterPattern(desc, 'ch-toto', ROSTER)).toBe(false);
  });

  it('returns false for an empty description', () => {
    expect(hasRosterFooterPattern('', 'ch-toto', ROSTER)).toBe(false);
  });
});

describe('collabHaystack', () => {
  it('drops the LVG footer so Nazuna is not admitted as a collaborator', () => {
    const hay = collabHaystack(TOTO_LOL_TITLE, TOTO_LVG_FOOTER, 'ch-toto', ROSTER);
    const nazuna = ROSTER.find((r) => r.channelId === 'ch-nazuna')!;
    expect(nazuna.chipTokens.some((t) => chipTokenMatches(hay, t))).toBe(false);
    // The other two footer-only teammates fall away with her.
    for (const id of ['ch-sumire', 'ch-uruha']) {
      const ch = ROSTER.find((r) => r.channelId === id)!;
      expect(ch.chipTokens.some((t) => chipTokenMatches(hay, t))).toBe(false);
    }
  });

  it('keeps the collaborators the title names', () => {
    const hay = collabHaystack(TOTO_LOL_TITLE, TOTO_LVG_FOOTER, 'ch-toto', ROSTER);
    for (const id of ['ch-yuuhi', 'ch-chise']) {
      const ch = ROSTER.find((r) => r.channelId === id)!;
      expect(ch.chipTokens.some((t) => chipTokenMatches(hay, t))).toBe(true);
    }
  });

  it('keeps the description when it is not footer-shaped', () => {
    const desc = 'コラボ相手: @SendoYuuhi さん';
    const hay = collabHaystack('ソロ配信です', desc, 'ch-toto', ROSTER);
    const yuuhi = ROSTER.find((r) => r.channelId === 'ch-yuuhi')!;
    expect(yuuhi.chipTokens.some((t) => chipTokenMatches(hay, t))).toBe(true);
  });

  it('tolerates a null description', () => {
    expect(collabHaystack('ソロ配信', null, 'ch-toto', ROSTER)).toBe('ソロ配信\n');
  });
});

describe('chipTokenMatches', () => {
  it('anchors ASCII tokens on word boundaries', () => {
    // The bare handle inside twitter.com/nazuna_kaga must NOT match 'nazuna':
    // '_' is a word char, so the token is buried inside a longer word.
    expect(chipTokenMatches('https://twitter.com/nazuna_kaga', 'nazuna')).toBe(false);
    expect(chipTokenMatches('w/ @nazunakaga よろしく', 'nazunakaga')).toBe(true);
  });

  it('uses substring matching for CJK tokens', () => {
    expect(chipTokenMatches('花芽なずな🍣', 'なずな')).toBe(true);
  });
});
