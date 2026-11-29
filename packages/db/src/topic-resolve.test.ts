import { describe, it, expect } from 'vitest';
import { resolveTopicSlug } from './topic';

describe('resolveTopicSlug', () => {
  it('maps canonical English names', () => {
    expect(resolveTopicSlug('Valorant')).toBe('valorant');
    expect(resolveTopicSlug('Minecraft')).toBe('minecraft');
  });

  it('is case-insensitive and trims whitespace', () => {
    expect(resolveTopicSlug('  apex legends  ')).toBe('apex');
    expect(resolveTopicSlug('VALORANT')).toBe('valorant');
  });

  it('maps the original Splatoon name', () => {
    expect(resolveTopicSlug('Splatoon')).toBe('splatoon');
  });

  it('handles Rainbow Six aliases', () => {
    expect(resolveTopicSlug('Rainbow Six Siege')).toBe('rainbow-six');
    expect(resolveTopicSlug('Rainbow Six')).toBe('rainbow-six');
  });

  it('maps Mahjong Soul / Jantama aliases to mahjong', () => {
    expect(resolveTopicSlug('Mahjong Soul')).toBe('mahjong');
    expect(resolveTopicSlug('mahjong')).toBe('mahjong');
    expect(resolveTopicSlug('Jantama')).toBe('mahjong');
  });

  it('returns null for unknown games', () => {
    expect(resolveTopicSlug('Stardew Valley')).toBeNull();
    expect(resolveTopicSlug('Some Made Up Game')).toBeNull();
  });

  it('returns null for null/empty/undefined', () => {
    expect(resolveTopicSlug(null)).toBeNull();
    expect(resolveTopicSlug(undefined)).toBeNull();
    expect(resolveTopicSlug('')).toBeNull();
  });

  it('ignores inherited object keys', () => {
    expect(resolveTopicSlug('constructor')).toBeNull();
    expect(resolveTopicSlug('__proto__')).toBeNull();
  });
});
