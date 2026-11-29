import { describe, it, expect } from 'vitest';
import { extractEventTags, bracketLabelToEventKey } from '@tsukimi/db';
import {
  isHostSelfTag,
  titleTagPrefilterPattern,
  bracketKeyPrefilterPattern,
} from './group-events';

/**
 * Regression for the RemiaAotsuki hashtag mega-event: a streamer's *general*
 * self-brand hashtag is written mashed-together (#RemiaAotsuki), but the
 * display name is spaced ("Remia Aotsuki 【VSPO! EN】"). The original guard
 * only compared the tag against whitespace-split tokens, so the concatenated
 * form matched nothing and her self-tag formed a 655-stream junk event that
 * collab-overlap then ballooned across the roster.
 */
describe('isHostSelfTag', () => {
  it('catches a concatenated self-brand hashtag against a spaced display name', () => {
    expect(
      isHostSelfTag('RemiaAotsuki', 'Remia Aotsuki 【VSPO! EN】', [
        '青月レミア',
        'あおつきれみあ',
        'remia',
      ]),
    ).toBe(true);
  });

  it('still catches the spaced/token and full forms (existing behaviour)', () => {
    expect(isHostSelfTag('龍巻ちせ', '龍巻ちせ / Tatsumaki Chise', null)).toBe(true);
    expect(isHostSelfTag('aotsuki', 'Remia Aotsuki 【VSPO! EN】', null)).toBe(true);
  });

  it('matches a concatenated form of a spaced alias', () => {
    expect(isHostSelfTag('tatsumakichise', '龍巻ちせ', ['Tatsumaki Chise'])).toBe(true);
  });

  it('does not treat a genuine event/tournament tag as a self-tag', () => {
    expect(
      isHostSelfTag('ぶいすぽGP', 'Remia Aotsuki 【VSPO! EN】', ['青月レミア', 'remia']),
    ).toBe(false);
    expect(isHostSelfTag('VCRRust', 'Remia Aotsuki 【VSPO! EN】', null)).toBe(false);
  });

  it('ignores brand suffixes so the collapse targets the name, not the org', () => {
    // The collapse drops 【VSPO! EN】; a tag of the suffix must NOT self-match.
    expect(isHostSelfTag('vspoen', 'Remia Aotsuki 【VSPO! EN】', null)).toBe(false);
  });

  it('returns false for empty/whitespace tags', () => {
    expect(isHostSelfTag('', 'Remia Aotsuki', null)).toBe(false);
    expect(isHostSelfTag('   ', 'Remia Aotsuki', null)).toBe(false);
  });
});

/**
 * Emulate Postgres ILIKE: `%` → any run, `_` → any single char, everything
 * else literal, case-insensitive. Lets the tests below assert the property the
 * peer scans actually depend on — the SQL prefilter is a SUPERSET of the JS
 * check, so it can never drop a real peer before the LIMIT is applied.
 */
function ilike(value: string, pattern: string): boolean {
  const re = [...pattern]
    .map((ch) => {
      if (ch === '%') return '[\\s\\S]*';
      if (ch === '_') return '[\\s\\S]';
      return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${re}$`, 'iu').test(value);
}

describe('titleTagPrefilterPattern', () => {
  const titles = [
    '【APEX】ぶいすぽGG本戦！ #ぶいすぽGG #VALORANT',
    'しゃるる杯 予選 #しゃるる杯',
    '＃しゃるる杯 全角ハッシュタグのケース',
    'RAGE Party Animals 出場します #RAGEPartyAnimals',
  ];

  it('matches every title the JS tag filter would keep (superset property)', () => {
    for (const title of titles) {
      for (const tag of extractEventTags(title)) {
        expect(ilike(title, titleTagPrefilterPattern(tag))).toBe(true);
      }
    }
  });

  it('is case-insensitive, so it never drops a peer the JS check would keep', () => {
    // extractEventTags preserves case and the JS filter compares exactly, so
    // ILIKE only ever admits MORE rows than the authoritative check.
    expect(ilike('RAGE Party Animals #ragepartyanimals', titleTagPrefilterPattern('RAGEPartyAnimals'))).toBe(true);
  });

  it('still excludes unrelated titles (the prefilter has to be selective)', () => {
    expect(ilike('雑談枠です #ぶいすぽ', titleTagPrefilterPattern('しゃるる杯'))).toBe(false);
  });
});

describe('bracketKeyPrefilterPattern', () => {
  it('matches a label whose key is NOT contiguous in the title', () => {
    // The regression guard: a naive `%key%` prefilter drops this row, and the
    // JS re-check never gets a chance to see it. 【V.C.R RUST】 normalizes to
    // "vcr" because normalizeEventLabel DELETES the dots.
    const title = '【V.C.R RUST】1日目 建築するぞ';
    const key = bracketLabelToEventKey('V.C.R RUST', 'Rust');
    expect(key).toBe('vcr');
    expect(ilike(title, bracketKeyPrefilterPattern(key!))).toBe(true);
    // …whereas the contiguous form this replaces would have missed it.
    expect(ilike(title, `%${key}%`)).toBe(false);
  });

  it('matches every spelling that normalizes to the same key (superset property)', () => {
    const variants: Array<[string, string | null]> = [
      ['VCR RUST', 'Rust'],
      ['VCR:Rust', 'Rust'],
      ['第2回 VCR RUST', 'Rust'],
      ['VCR RUST3', 'Rust'],
    ];
    for (const [label, game] of variants) {
      const key = bracketLabelToEventKey(label, game);
      expect(key).toBe('vcr');
      expect(ilike(`【${label}】参加します`, bracketKeyPrefilterPattern('vcr'))).toBe(true);
    }
  });

  it('handles CJK keys, where the pattern is genuinely selective', () => {
    const key = bracketLabelToEventKey('しゃるる杯', null);
    expect(key).toBe('しゃるる杯');
    expect(ilike('【しゃるる杯】決勝', bracketKeyPrefilterPattern(key!))).toBe(true);
    expect(ilike('【ぶいすぽGG】決勝', bracketKeyPrefilterPattern(key!))).toBe(false);
  });
});
