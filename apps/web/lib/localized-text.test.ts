import { describe, expect, it } from 'vitest';
import { pickLocalizedText } from './i18n';

/**
 * `stream_event.description` is a jsonb per-locale map. It reached production
 * declared as `text` in the Drizzle schema, so every reader was typed
 * `string | null`, TypeScript was satisfied all the way into JSX, and the home
 * banner rendered the raw object — "Objects are not valid as a React child
 * (found: object with keys {ja})" — taking the whole home page down for every
 * viewer while a multi-member event was live.
 *
 * The schema and both render sites are fixed; this pins the resolver they all
 * depend on, which shipped without one.
 */
describe('pickLocalizedText', () => {
  const full: Record<string, string> = {
    en: 'Rust PvP event hosted by LEON.',
    ja: 'LEON代表主催の Rust PvP イベント。',
    'zh-Hans': 'LEON 主办的 Rust PvP 活动。',
    'zh-Hant': 'LEON 主辦的 Rust PvP 活動。',
  };

  it('returns the viewer’s own locale when the map has it', () => {
    expect(pickLocalizedText(full, 'ja')).toBe(full.ja);
    expect(pickLocalizedText(full, 'en')).toBe(full.en);
    expect(pickLocalizedText(full, 'zh-Hant')).toBe(full['zh-Hant']);
    expect(pickLocalizedText(full, 'zh-Hans')).toBe(full['zh-Hans']);
  });

  it('falls back to ja before anything else', () => {
    // Deliberate: ja is the source language of nearly every event, so a
    // partially-written map degrades to the original rather than to a
    // translation of it.
    expect(pickLocalizedText({ ja: 'げんぶん', en: 'english' }, 'zh-Hant')).toBe('げんぶん');
  });

  it('walks ja → zh-Hant → zh-Hans → en', () => {
    expect(pickLocalizedText({ 'zh-Hant': 'A', 'zh-Hans': 'B', en: 'C' }, 'ja')).toBe('A');
    expect(pickLocalizedText({ 'zh-Hans': 'B', en: 'C' }, 'ja')).toBe('B');
    expect(pickLocalizedText({ en: 'C' }, 'ja')).toBe('C');
  });

  it('takes any remaining entry rather than showing nothing', () => {
    // A curated description in an unexpected language still tells the reader
    // more than a blank space.
    expect(pickLocalizedText({ ko: '한국어' }, 'ja')).toBe('한국어');
  });

  it('returns null only for an absent or empty map, so `desc && …` gates hold', () => {
    expect(pickLocalizedText(null, 'ja')).toBeNull();
    expect(pickLocalizedText(undefined, 'ja')).toBeNull();
    expect(pickLocalizedText({}, 'ja')).toBeNull();
    // Blank strings are not content.
    expect(pickLocalizedText({ ja: '', en: '   ' }, 'ja')).toBeNull();
  });

  it('skips a blank entry for the viewer’s locale instead of returning it', () => {
    expect(pickLocalizedText({ ja: '   ', en: 'english' }, 'ja')).toBe('english');
  });

  it('never returns a non-string, whatever the jsonb actually holds', () => {
    // The guarantee both render sites depend on: the column is jsonb, so a
    // malformed row is a data problem, not a crash.
    const malformed = [
      { ja: { nested: 'x' } },
      { ja: 123 },
      { ja: null },
      { ja: ['x'] },
    ] as unknown as Record<string, string>[];
    for (const value of malformed) {
      const out = pickLocalizedText(value, 'ja');
      expect(out === null || typeof out === 'string', JSON.stringify(value)).toBe(true);
    }
  });
});
