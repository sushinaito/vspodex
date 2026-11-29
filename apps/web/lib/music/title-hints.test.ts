import { describe, expect, it } from 'vitest';
import { artistHint, titleHint } from './title-hints';

describe('titleHint', () => {
  it('strips bracketed cover/MV markers and the channel suffix after a slash', () => {
    expect(titleHint('【cover】夜明けと蛍 / covered by VSPO')).toBe('夜明けと蛍');
    expect(titleHint('【Original MV】Stellar / Channel')).toBe('Stellar');
  });

  it('unwraps Japanese quote pairs without dropping their content', () => {
    expect(titleHint('「Stellar」/ ARTIST')).toBe('Stellar');
    expect(titleHint('『Quoted』 song')).toBe('Quoted song');
  });

  it('removes hashtag tails for both half-width and full-width hash characters', () => {
    expect(titleHint('Stellar #shorts')).toBe('Stellar');
    expect(titleHint('Stellar ＃tag1 ＃tag2')).toBe('Stellar');
  });

  it('takes the first segment when the title is split by a slash (half- or full-width)', () => {
    expect(titleHint('SongTitle / ARTIST')).toBe('SongTitle');
    expect(titleHint('SongTitle／ARTIST')).toBe('SongTitle');
  });

  it('drops bare Japanese noise keywords that are not inside brackets', () => {
    expect(titleHint('夜明けと蛍 歌ってみた')).toBe('夜明けと蛍');
    expect(titleHint('オリジナル曲 Stellar')).toBe('Stellar');
  });

  it('collapses internal whitespace and caps the result at 200 characters', () => {
    expect(titleHint('  spaced     out   title  ')).toBe('spaced out title');
    expect(titleHint('a'.repeat(300))).toHaveLength(200);
  });
});

describe('artistHint', () => {
  it('extracts the segment after a slash, stopping at brackets/hashtags', () => {
    expect(artistHint('夜明けと蛍 / VSPO【MV】')).toBe('VSPO');
    expect(artistHint('Stellar / ARTIST NAME')).toBe('ARTIST NAME');
    expect(artistHint('SongTitle ／ Full Width Artist')).toBe('Full Width Artist');
  });

  it('falls back to the "covered by …" form when there is no slash', () => {
    expect(artistHint('Stellar covered by VSPO')).toBe('VSPO');
    expect(artistHint('Stellar Cover By VSPO')).toBe('VSPO');
  });

  it('prefers the slash form over the "covered by" form when both are present', () => {
    expect(artistHint('Stellar / SLASH ARTIST covered by OTHER')).toBe('SLASH ARTIST covered by OTHER');
  });

  it('returns an empty string when no artist marker is present', () => {
    expect(artistHint('A title with no markers at all')).toBe('');
    expect(artistHint('')).toBe('');
  });

  it('caps the extracted artist at 200 characters', () => {
    expect(artistHint(`Song / ${'x'.repeat(300)}`)).toHaveLength(200);
  });
});
