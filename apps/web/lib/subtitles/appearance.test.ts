import { describe, expect, it } from 'vitest';
import { DEFAULT_SUBTITLE_APPEARANCE, parseSubtitleAppearance, subtitleAppearanceSchema } from './appearance';

describe('subtitle appearance', () => {
  it('uses readable defaults for absent or malformed stored settings', () => {
    for (const value of [null, undefined, {}, 'bad', { ...DEFAULT_SUBTITLE_APPEARANCE, color: 'url(evil)' }]) {
      expect(parseSubtitleAppearance(value)).toEqual(DEFAULT_SUBTITLE_APPEARANCE);
    }
  });
  it('accepts the full slider range and Japanese off', () => {
    for (const edge of [0, 100]) {
      const value = { fontSize: edge === 0 ? 12 : 64, color: '#ffCC00', textOpacity: edge, backgroundOpacity: edge, showJapanese: false };
      expect(parseSubtitleAppearance(value)).toEqual(value);
    }
  });
  it('rejects out-of-range, non-numeric, non-boolean and extra values', () => {
    for (const patch of [{fontSize: 65}, {fontSize: 11}, {fontSize: 18.5}, {textOpacity: NaN}, {backgroundOpacity: -1}, {textOpacity: 101}, {fontSize: '24'}, {showJapanese: 'false'}, {userId: 'another-user'}, {color: '#fff'}]) {
      expect(subtitleAppearanceSchema.safeParse({...DEFAULT_SUBTITLE_APPEARANCE, ...patch}).success).toBe(false);
    }
  });
});
