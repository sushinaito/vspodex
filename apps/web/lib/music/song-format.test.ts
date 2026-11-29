import { describe, expect, it } from 'vitest';
import { formatSongReleaseDate, songLanguageName, songReleaseDateIso } from './song-format';

// 2026-10-14 00:30 JST — still the 13th in UTC.
const earlyJst = new Date('2026-10-13T15:30:00Z');

describe('song release dates', () => {
  it('use the Japan calendar day, not UTC', () => {
    expect(songReleaseDateIso(earlyJst)).toBe('2026-10-14');
    expect(formatSongReleaseDate(earlyJst, 'en')).toBe('Oct 14, 2026');
  });

  it('are localized', () => {
    expect(formatSongReleaseDate(earlyJst, 'ja')).toContain('14');
    expect(formatSongReleaseDate(earlyJst, 'ja')).not.toBe(formatSongReleaseDate(earlyJst, 'en'));
  });
});

describe('songLanguageName', () => {
  it('names the language in the viewer locale', () => {
    expect(songLanguageName('ja', 'en')).toBe('Japanese');
    expect(songLanguageName('ja', 'ja')).toBe('日本語');
    expect(songLanguageName('en', 'zh-Hant')).toBe('英文');
  });

  it('falls back to the code when it cannot be named', () => {
    expect(songLanguageName('not a code', 'en')).toBe('NOT A CODE');
  });
});
