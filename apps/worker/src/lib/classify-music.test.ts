import { describe, expect, it } from 'vitest';
import { classifyMusicTitle } from './classify-music';

describe('classifyMusicTitle', () => {
  it('classifies high-confidence bracketed cover, original, and MV titles', () => {
    expect(classifyMusicTitle('【cover】夜明けと蛍 / covered by VSPO')).toEqual({
      type: 'cover_video',
      score: 1,
      reason: 'cover-bracket',
    });
    expect(classifyMusicTitle('【Original Song】New track')).toEqual({
      type: 'original',
      score: 1,
      reason: 'original-bracket',
    });
    expect(classifyMusicTitle('【MV】Official release')).toEqual({
      type: 'mv',
      score: 1,
      reason: 'mv-bracket',
    });
  });

  it('prioritizes original song classification over MV format when both are present', () => {
    expect(classifyMusicTitle('【Original MV】Stellar')).toEqual({
      type: 'original',
      score: 1,
      reason: 'original-bracket',
    });
  });

  it('classifies Japanese original and utatte-mita titles with calibrated confidence', () => {
    expect(classifyMusicTitle('オリジナル曲「Stellar」')).toEqual({
      type: 'original',
      score: 1,
      reason: 'original-jp',
    });
    expect(classifyMusicTitle('夜明けと蛍 歌ってみた')).toEqual({
      type: 'cover_video',
      score: 0.85,
      reason: 'cover-utatte-mita',
    });
  });

  it('classifies English word-boundary music markers without matching embedded substrings', () => {
    expect(classifyMusicTitle('Stellar cover by VSPO')).toEqual({
      type: 'cover_video',
      score: 0.9,
      reason: 'cover-word',
    });
    expect(classifyMusicTitle('New song MV')).toEqual({
      type: 'mv',
      score: 0.7,
      reason: 'mv-token',
    });
    expect(classifyMusicTitle('AMV editing stream')).toBeNull();
  });

  it('excludes karaoke and watch-party streams even when they mention cover keywords', () => {
    expect(classifyMusicTitle('歌枠 cover night')).toBeNull();
    expect(classifyMusicTitle('カラオケ配信【MV】')).toBeNull();
    expect(classifyMusicTitle('watch party for the new cover')).toBeNull();
  });

  it('excludes announcement and discussion streams about a cover upload', () => {
    expect(classifyMusicTitle('歌ってみた投稿しました 雑談')).toBeNull();
    expect(classifyMusicTitle('cover 出しました 感想会')).toBeNull();
    expect(classifyMusicTitle('新しいcoverどうだった？')).toBeNull();
  });

  it('returns null for unrelated titles', () => {
    expect(classifyMusicTitle('APEX ranked endurance stream')).toBeNull();
    expect(classifyMusicTitle('')).toBeNull();
  });
});
