import { describe, it, expect } from 'vitest';
import {
  extractEventTags,
  isLikelyEventTag,
  buildEventSlug,
  extractBracketLabels,
  normalizeEventLabel,
  bracketLabelToEventKey,
  labelAppearsVerbatim,
} from './event-detection';

describe('extractEventTags', () => {
  it('pulls a single Japanese hashtag', () => {
    expect(extractEventTags('【APEX】#ぶいすぽわんにゃんバトル DAY1')).toEqual([
      'ぶいすぽわんにゃんバトル',
    ]);
  });

  it('pulls multiple hashtags from one title', () => {
    expect(
      extractEventTags('#RAGEPartyAnimals 大会 #ぶいすぽわんにゃんバトル'),
    ).toEqual(['RAGEPartyAnimals', 'ぶいすぽわんにゃんバトル']);
  });

  it('handles full-width ＃', () => {
    expect(extractEventTags('＃ぶいすぽわんにゃんバトル ＃shorts')).toEqual([
      'ぶいすぽわんにゃんバトル',
    ]);
  });

  it('preserves underscores, hyphens, and dots inside tags', () => {
    expect(extractEventTags('#vsponyanyan_2026 #VSPO-EN.collab')).toEqual([
      'vsponyanyan_2026',
      'VSPO-EN.collab',
    ]);
  });

  it('drops short tags', () => {
    expect(extractEventTags('#A #AB #ABC #ABCD')).toEqual(['ABCD']);
  });

  it('drops all-numeric tags', () => {
    expect(extractEventTags('#100 #2026 #event2026')).toEqual(['event2026']);
  });

  it('drops generic platform/category tags', () => {
    expect(
      extractEventTags('#shorts #live #karaoke #vtuber #ぶいすぽ #歌枠'),
    ).toEqual([]);
  });

  it('returns empty for titles with no hashtags', () => {
    expect(extractEventTags('【LIVE】今日のAPEX練習')).toEqual([]);
  });

  it('returns empty for empty/null-ish input', () => {
    expect(extractEventTags('')).toEqual([]);
  });

  it('stops a tag at whitespace and punctuation', () => {
    expect(extractEventTags('#tag1, #tag2! #tag3 done')).toEqual([
      'tag1',
      'tag2',
      'tag3',
    ]);
  });
});

describe('isLikelyEventTag', () => {
  it('is case-insensitive for generic ASCII tags', () => {
    expect(isLikelyEventTag('SHORTS')).toBe(false);
    expect(isLikelyEventTag('Shorts')).toBe(false);
    expect(isLikelyEventTag('live')).toBe(false);
  });

  it('rejects game-name tags via the topic ruleset', () => {
    expect(isLikelyEventTag('APEX')).toBe(false);
    expect(isLikelyEventTag('VALORANT')).toBe(false);
    expect(isLikelyEventTag('Minecraft')).toBe(false);
    expect(isLikelyEventTag('マイクラ')).toBe(false);
    expect(isLikelyEventTag('エーペックス')).toBe(false);
    expect(isLikelyEventTag('Splatoon')).toBe(false);
    expect(isLikelyEventTag('スプラ')).toBe(false);
  });

  it('rejects extra game tags not covered by topic.ts', () => {
    expect(isLikelyEventTag('fortnite')).toBe(false);
    expect(isLikelyEventTag('FORTNITE')).toBe(false);
    expect(isLikelyEventTag('overwatch2')).toBe(false);
  });

  it('still accepts a real event tag that contains a game-name substring', () => {
    // The hashtag-detector treats tags as opaque tokens; a tournament tag
    // built around a game name is still a real event anchor. e.g.
    // "RAGEAPEXMaster" matches /\bAPEX\b/i but the boundary trips —
    // confirm common composed tags survive.
    expect(isLikelyEventTag('RAGEPartyAnimals')).toBe(true);
    expect(isLikelyEventTag('ぶいすぽわんにゃんバトル')).toBe(true);
  });
});

describe('buildEventSlug', () => {
  const may2026 = new Date('2026-05-09T10:00:00Z');

  it('builds an ASCII slug from a Latin-script tag', () => {
    expect(buildEventSlug('RAGEPartyAnimals', may2026)).toBe(
      'ragepartyanimals-2026-05',
    );
  });

  it('hyphenates non-alphanumeric chars in ASCII tags', () => {
    expect(buildEventSlug('VSPO_EN.Cup-2', may2026)).toBe('vspo-en-cup-2-2026-05');
  });

  it('hashes non-ASCII tags into a stable opaque slug', () => {
    const slug = buildEventSlug('ぶいすぽわんにゃんバトル', may2026);
    expect(slug).toMatch(/^event-[a-f0-9]{8}-2026-05$/);
  });

  it('stable hash: same tag + month → same slug', () => {
    const a = buildEventSlug('ぶいすぽわんにゃんバトル', may2026);
    const b = buildEventSlug('ぶいすぽわんにゃんバトル', new Date('2026-05-31T00:00:00Z'));
    expect(a).toBe(b);
  });

  it('uses anchor month for the date suffix', () => {
    expect(buildEventSlug('CupOne', new Date('2026-12-31T23:59:59Z'))).toBe(
      'cupone-2026-12',
    );
  });

  it('zero-pads single-digit months', () => {
    expect(buildEventSlug('CupTwo', new Date('2026-01-15T00:00:00Z'))).toBe(
      'cuptwo-2026-01',
    );
  });
});

describe('extractBracketLabels', () => {
  it('pulls content from 【】 and ◤◢ brackets', () => {
    expect(extractBracketLabels('【VCR RUST】tier2見たいな【ぶいすぽ/一ノ瀬うるは】')).toEqual([
      'VCR RUST',
      'ぶいすぽ/一ノ瀬うるは',
    ]);
    expect(extractBracketLabels('◤  VCR RUST  ◢　今日もファーム')).toEqual(['VCR RUST']);
  });

  it('returns [] when there are no brackets', () => {
    expect(extractBracketLabels('マイカーほしいなあ＃4')).toEqual([]);
  });
});

describe('normalizeEventLabel', () => {
  it('collapses spacing, punctuation and trailing season digits to one key', () => {
    expect(normalizeEventLabel('VCR RUST')).toBe('vcrrust');
    expect(normalizeEventLabel('VCR:Rust')).toBe('vcrrust');
    expect(normalizeEventLabel('VCR RUST3')).toBe('vcrrust');
    expect(normalizeEventLabel('第2回しゃるる杯')).toBe('しゃるる杯');
  });
});

describe('bracketLabelToEventKey', () => {
  it('keeps a real event label, stripping the game to the distinguishing token', () => {
    // All VCR Rust variants collapse to the same stable key regardless of
    // spacing / season number / delimiter.
    expect(bracketLabelToEventKey('VCR RUST', 'Rust')).toBe('vcr');
    expect(bracketLabelToEventKey('VCR:Rust', 'Rust')).toBe('vcr');
    expect(bracketLabelToEventKey('VCR RUST3', 'Rust')).toBe('vcr');
  });

  it('rejects a bare game tag (nothing distinguishing remains)', () => {
    expect(bracketLabelToEventKey('Rust', 'Rust')).toBeNull();
    expect(bracketLabelToEventKey('RUST', 'Rust')).toBeNull();
    // Short-form game name with no topic-independent residue.
    expect(bracketLabelToEventKey('APEX', 'Apex Legends')).toBeNull();
  });

  // Oct 13: 【APEX LEGENDS】 left "legends" once the APEX topic rule ran first, and every
  // Apex stream since 2019 joined one 793-stream "Apex Legends" event; 【PUBG】 did the same.
  it('rejects the full or bare name of the game, whichever rule would match first', () => {
    expect(bracketLabelToEventKey('APEX LEGENDS', 'Apex Legends')).toBeNull();
    expect(bracketLabelToEventKey('Apex Legends', 'Apex Legends')).toBeNull();
    // Unclassified peers: the label alone is a game we map to a topic.
    expect(bracketLabelToEventKey('APEX LEGENDS', null)).toBeNull();
    // A bare alias of the stream's game.
    expect(bracketLabelToEventKey('PUBG', 'PUBG: Battlegrounds')).toBeNull();
    expect(bracketLabelToEventKey('Minecraft Dungeons II', 'Minecraft Dungeons II')).toBeNull();
    // A known game alias needs no game on the stream (unclassified streams and peers).
    for (const game of [null, '', '  ']) {
      expect(bracketLabelToEventKey('PUBG', game)).toBeNull();
      expect(bracketLabelToEventKey('PEAK', game)).toBeNull();
    }
    // Only the table's own entries count, not inherited object keys.
    expect(bracketLabelToEventKey('constructor', null)).toBe('constructor');
  });

  it('strips localized full game names that a topic rule only partly matches', () => {
    expect(bracketLabelToEventKey('エーペックスレジェンズ', 'Apex Legends')).toBeNull();
    expect(bracketLabelToEventKey('エーペックス・レジェンズ', null)).toBeNull();
    expect(bracketLabelToEventKey('スプラトゥーン3', 'Splatoon 3')).toBeNull();
    expect(bracketLabelToEventKey('レインボーシックス シージ', null)).toBeNull();
    expect(bracketLabelToEventKey('マインクラフト', null)).toBeNull();
    expect(bracketLabelToEventKey('エーペックスレジェンズ しゃるる杯', 'Apex Legends')).toBe('しゃるる杯');
    expect(bracketLabelToEventKey('スプラトゥーン3 しゃるる杯', null)).toBe('しゃるる杯');
  });

  it('still keeps an event named alongside the full game name', () => {
    expect(bracketLabelToEventKey('CR CUP APEX', 'Apex Legends')).toBe('crcup');
    expect(bracketLabelToEventKey('APEX LEGENDS しゃるる杯', 'Apex Legends')).toBe('しゃるる杯');
    expect(bracketLabelToEventKey('VCR RUST', 'Rust')).toBe('vcr');
  });

  it('rejects org branding and generic event words on their own', () => {
    expect(bracketLabelToEventKey('VSPO! EN', null)).toBeNull();
    expect(bracketLabelToEventKey('ぶいすぽっ！', null)).toBeNull();
    expect(bracketLabelToEventKey('大会', null)).toBeNull();
    expect(bracketLabelToEventKey('VALORANT大会', 'VALORANT')).toBeNull();
  });

  it('keeps a named tournament that pairs a distinguishing token with an event word', () => {
    expect(bracketLabelToEventKey('しゃるる杯', null)).toBe('しゃるる杯');
  });
});

describe('labelAppearsVerbatim', () => {
  it('matches a label written in the title, folding case and spaces', () => {
    expect(labelAppearsVerbatim('VCR RUST', 'VCR RUSTやる〜！', null)).toBe(true);
    expect(labelAppearsVerbatim('vcr rust', 'today: VCRRUST day 3', null)).toBe(true);
  });

  it('matches a label written only in the description', () => {
    expect(labelAppearsVerbatim('しゃるる杯', 'ランクやる', 'エントリー：しゃるる杯 本戦')).toBe(true);
  });

  it('rejects a label that appears in no supplied text (hallucination filter)', () => {
    expect(labelAppearsVerbatim('VCR RUST', '【Rust】ソロ建築', 'メンバーシップはこちら')).toBe(false);
    expect(labelAppearsVerbatim('RAGE', null, undefined)).toBe(false);
  });

  it('is false for an empty label', () => {
    expect(labelAppearsVerbatim('', 'anything')).toBe(false);
  });
});
