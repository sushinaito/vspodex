import { describe, expect, it } from 'vitest';

import {
  findPlaylistPerformerIds,
  normalizePlaylistSongTitle,
  type MusicRosterEntry,
} from './music-metadata';

describe('normalizePlaylistSongTitle', () => {
  it.each([
    ['アゲアゲアゲイン (Ageage Again) / Covered by Riko Solari', 'アゲアゲアゲイン (Ageage Again)'],
    ['会心の一撃 / 蝶屋はなび cover', '会心の一撃'],
    ['竹取オーバーナイトセンセーション / 紫宮るな 如月れん cover', '竹取オーバーナイトセンセーション'],
    ['コネクト / 紫宮るな 花芽なずな cover', 'コネクト'],
    [
      '天天天国地獄国 (Tententengokujigokugoku) / cover by Juno Umezono & Eris Suzukami【ENG sub】',
      '天天天国地獄国 (Tententengokujigokugoku)',
    ],
    ['花になって『Remia COVER』#vspo_en', '花になって'],
    ['Beyond The Way 『青月レミア x 如月れん x 蝶屋はなび COVER』', 'Beyond The Way'],
    ['🎀『カウントダウンラブ』 / 花芽すみれ【Cover】', 'カウントダウンラブ'],
    ['『東京サマーセッション』Cover 花芽なずな/花芽すみれ【歌ってみた】', '東京サマーセッション'],
    [
      '登録者80万人ありがとう✨「アンノウン・マザーグース」歌ってみた 胡桃のあ',
      'アンノウン・マザーグース',
    ],
  ])('extracts %s', (raw, expected) => {
    expect(normalizePlaylistSongTitle(raw)).toBe(expected);
  });
});

describe('findPlaylistPerformerIds', () => {
  const roster: MusicRosterEntry[] = [
    { id: 'sumire', displayName: '花芽すみれ / Kaga Sumire', aliases: ['花芽すみれ', 'すみれ'] },
    { id: 'nazuna', displayName: '花芽なずな / Nazuna Kaga', aliases: ['花芽なずな', 'なずな'] },
    { id: 'runa', displayName: '紫宮るな / Shinomiya Runa', aliases: ['紫宮るな', 'runa'] },
  ];

  it('returns every full roster name in the title plus the uploader', () => {
    expect(
      findPlaylistPerformerIds('コネクト / 紫宮るな 花芽なずな cover', 'runa', roster),
    ).toEqual(['runa', 'nazuna']);
  });

  it('does not attribute short nickname fragments', () => {
    expect(findPlaylistPerformerIds('すみれ色の歌', 'nazuna', roster)).toEqual(['nazuna']);
  });
});
