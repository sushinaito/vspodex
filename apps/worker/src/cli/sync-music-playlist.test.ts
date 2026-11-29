import { describe, expect, it } from 'vitest';

import {
  inferPlaylistPerformanceType,
  MUSIC_PLAYLIST_MAX_VIDEOS,
} from './sync-music-playlist';

describe('sync music playlist', () => {
  it('keeps the daily YouTube playlist walk bounded to four item pages', () => {
    expect(MUSIC_PLAYLIST_MAX_VIDEOS).toBe(200);
  });

  it('uses title evidence when available', () => {
    expect(inferPlaylistPerformanceType('Song / covered by VSPO')).toBe('cover_video');
    expect(inferPlaylistPerformanceType('【Original Song】New track')).toBe('original');
  });

  it('uses a neutral MV type when the curated song title is ambiguous', () => {
    expect(inferPlaylistPerformanceType('アネモネ / 神成きゅぴ')).toBe('mv');
  });
});
