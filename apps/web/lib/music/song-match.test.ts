import { describe, it, expect } from 'vitest';
import { matchSongList, type SongIndexEntry } from './song-match';

function song(p: Partial<SongIndexEntry> & { id: string; title: string }): SongIndexEntry {
  return {
    artist: null,
    songType: 'cover',
    isVspoOriginal: false,
    performanceCount: 1,
    ...p,
  };
}

// Titles lifted from the real catalogue, which is 242/313 Japanese.
const CATALOGUE: SongIndexEntry[] = [
  song({ id: 'a', title: 'ヒステリックナイトガール', artist: 'ナナホシ管弦楽団' }),
  song({ id: 'b', title: 'アイドル', artist: 'YOASOBI', performanceCount: 6 }),
  song({ id: 'c', title: '君の知らない物語', artist: 'supercell' }),
  song({ id: 'd', title: 'モニタリング', artist: 'Eve' }),
  song({ id: 'e', title: 'Idol Song', artist: 'YOASOBI', performanceCount: 2 }),
  song({ id: 'f', title: 'ぶいすぽっ！のうた', isVspoOriginal: true }),
];

const find = (q: string, limit = 10) =>
  matchSongList(CATALOGUE, q, { limit }).rows.map((r) => r.id);

describe('matchSongList', () => {
  it('matches a Japanese title typed in its own script', () => {
    expect(find('ヒステリック')).toContain('a');
    expect(find('君の知らない物語')).toEqual(['c']);
  });

  it('matches a katakana title typed in hiragana', () => {
    // The whole point: これ is the same word, one IME convert-key away, and
    // ILIKE cannot fold it.
    expect(find('ひすてりっく')).toContain('a');
    expect(find('もにたりんぐ')).toContain('d');
  });

  it('matches a half-width katakana query', () => {
    expect(find('ﾓﾆﾀﾘﾝｸﾞ')).toContain('d');
  });

  it('matches on the original artist', () => {
    expect(find('YOASOBI')).toEqual(expect.arrayContaining(['b', 'e']));
    expect(find('supercell')).toEqual(['c']);
  });

  it('is case- and width-insensitive for latin', () => {
    expect(find('yoasobi')).toEqual(find('ＹＯＡＳＯＢＩ'));
  });

  it('ranks an exact title above a substring match', () => {
    // 'アイドル' is exactly song b and a prefix of nothing else here;
    // 'Idol Song' only brushes the query via its artist.
    expect(find('アイドル')[0]).toBe('b');
  });

  it('breaks ties by performance count', () => {
    // Both b and e match the artist exactly; b has 6 performances to e's 2.
    expect(find('yoasobi')[0]).toBe('b');
  });

  it('reports the full match count independent of the page slice', () => {
    const page = matchSongList(CATALOGUE, 'yoasobi', { limit: 1 });
    expect(page.rows).toHaveLength(1);
    expect(page.total).toBe(2);
  });

  it('paginates without losing or repeating rows', () => {
    const first = matchSongList(CATALOGUE, 'yoasobi', { limit: 1, offset: 0 });
    const second = matchSongList(CATALOGUE, 'yoasobi', { limit: 1, offset: 1 });
    expect(first.rows[0]!.id).not.toBe(second.rows[0]!.id);
    expect(second.total).toBe(2);
  });

  it('returns nothing for an empty or whitespace query', () => {
    expect(matchSongList(CATALOGUE, '', { limit: 5 })).toEqual({ rows: [], total: 0 });
    expect(matchSongList(CATALOGUE, '   ', { limit: 5 })).toEqual({ rows: [], total: 0 });
  });

  it('does not match a song with no overlap', () => {
    expect(find('エーペックス')).toEqual([]);
  });

  it('handles a VSpo original with no artist without throwing', () => {
    expect(find('ぶいすぽ')).toContain('f');
  });
});
