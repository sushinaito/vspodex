import { describe, expect, it } from 'vitest';
import { foldGameName, normalizeBoxArtTemplate, pickCategoryMatch } from './category-art-match';

describe('foldGameName', () => {
  it('ignores case, punctuation and spacing', () => {
    expect(foldGameName('Street Fighter 6')).toBe('streetfighter6');
    expect(foldGameName('STREET-FIGHTER  6')).toBe('streetfighter6');
    expect(foldGameName('Counter-Strike')).toBe('counterstrike');
  });
  it('folds full-width ASCII but keeps scripts distinct', () => {
    expect(foldGameName('ＡＰＥＸ')).toBe('apex');
    expect(foldGameName('ストリートファイター6')).not.toBe('streetfighter6');
  });
});

describe('pickCategoryMatch', () => {
  const hits = [
    { id: '1', name: 'Apex Legends: Mobile', box_art_url: 'a' },
    { id: '2', name: 'Apex Legends', box_art_url: 'b' },
  ];
  it('returns only an exact folded match, not the top fuzzy hit', () => {
    expect(pickCategoryMatch('apex legends', hits)?.id).toBe('2');
    expect(pickCategoryMatch('Apex', hits)).toBeNull();
  });
  it('rejects an empty label', () => {
    expect(pickCategoryMatch('  ', hits)).toBeNull();
  });
});

describe('normalizeBoxArtTemplate', () => {
  it('keeps a template, re-opens a fixed size, and drops placeholders', () => {
    const t = 'https://static-cdn.jtvnw.net/ttv-boxart/511224-{width}x{height}.jpg';
    expect(normalizeBoxArtTemplate(t)).toBe(t);
    expect(normalizeBoxArtTemplate('')).toBeNull();
    expect(normalizeBoxArtTemplate('https://static-cdn.jtvnw.net/ttv-static/404_boxart-{width}x{height}.jpg')).toBeNull();
    expect(normalizeBoxArtTemplate('https://example.com/fixed-285x380.jpg')).toBe(
      'https://example.com/fixed-{width}x{height}.jpg',
    );
    expect(normalizeBoxArtTemplate('https://example.com/no-size.jpg')).toBeNull();
  });
});
