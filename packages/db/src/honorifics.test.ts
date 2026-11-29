import { describe, it, expect } from 'vitest';
import { normalizeForMatch } from './honorifics';

describe('normalizeForMatch', () => {
  it('strips Japanese honorific suffixes', () => {
    expect(normalizeForMatch('ひなの先輩')).toBe('ひなの');
    expect(normalizeForMatch('ハルさん')).toBe('ハル');
    expect(normalizeForMatch('なずなちゃん')).toBe('なずな');
    expect(normalizeForMatch('カセンくん')).toBe('カセン');
    expect(normalizeForMatch('ありさか様')).toBe('ありさか');
  });

  it('strips English-style honorifics with whitespace separator', () => {
    expect(normalizeForMatch('Hal san')).toBe('Hal');
    expect(normalizeForMatch('Hal Senpai')).toBe('Hal');
    expect(normalizeForMatch('Nazuna chan')).toBe('Nazuna');
    expect(normalizeForMatch('Aki SAMA')).toBe('Aki'); // case-insensitive
  });

  it('strips stacked honorifics (one repeat)', () => {
    expect(normalizeForMatch('ひなのちゃんさん')).toBe('ひなの');
  });

  it('does not strip a suffix that IS the entire name', () => {
    expect(normalizeForMatch('さん')).toBe('さん');
    expect(normalizeForMatch('先輩')).toBe('先輩');
  });

  it('leaves names without honorifics untouched', () => {
    expect(normalizeForMatch('渋谷ハル')).toBe('渋谷ハル');
    expect(normalizeForMatch('Nazuna Kaga')).toBe('Nazuna Kaga');
    expect(normalizeForMatch('k4sen')).toBe('k4sen');
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeForMatch('  ありさか先輩  ')).toBe('ありさか');
  });

  it('returns empty string for empty input', () => {
    expect(normalizeForMatch('')).toBe('');
    expect(normalizeForMatch('   ')).toBe('');
  });
});
