import { describe, expect, it } from 'vitest';
import {
  assessClipChannel,
  extractLicenseNumber,
  extractSourceVideoId,
  extractClipSource,
  parseClipDescription,
} from './clip-license';

describe('extractSourceVideoId', () => {
  it('pulls the id out of every YouTube URL shape clippers use', () => {
    expect(extractSourceVideoId('元配信: https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(extractSourceVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(
      'dQw4w9WgXcQ',
    );
    expect(extractSourceVideoId('https://www.youtube.com/live/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(extractSourceVideoId('https://youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(extractSourceVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
  });

  it('handles a watch URL with parameters before v=', () => {
    expect(
      extractSourceVideoId('https://www.youtube.com/watch?app=desktop&v=dQw4w9WgXcQ&t=90s'),
    ).toBe('dQw4w9WgXcQ');
  });

  it('takes the FIRST link — clip descriptions lead with the source', () => {
    // Source first, then the clipper's own socials and other clips. Taking
    // the last or most-frequent link would attribute the clip to whatever
    // the clipper happened to promote hardest.
    const desc = [
      '元配信様: https://youtu.be/AAAAAAAAAAA',
      '',
      'チャンネル登録: https://www.youtube.com/watch?v=BBBBBBBBBBB',
      '前回の切り抜き: https://youtu.be/CCCCCCCCCCC',
    ].join('\n');
    expect(extractSourceVideoId(desc)).toBe('AAAAAAAAAAA');
  });

  it('returns null when there is no YouTube link at all', () => {
    expect(extractSourceVideoId('https://twitch.tv/someone')).toBeNull();
    expect(extractSourceVideoId('')).toBeNull();
    expect(extractSourceVideoId(null)).toBeNull();
  });

  it('does not match an 11-char-lookalike that is not a video path', () => {
    expect(extractSourceVideoId('https://www.youtube.com/@somechannelname')).toBeNull();
  });
});

describe('extractLicenseNumber', () => {
  it('reads the labelled Japanese form with either colon', () => {
    expect(extractLicenseNumber('許諾番号: VSP-01234')).toEqual({
      licenseNumber: 'VSP-01234',
      agency: 'labelled',
    });
    expect(extractLicenseNumber('許諾番号：ABC123')).toEqual({
      licenseNumber: 'ABC123',
      agency: 'labelled',
    });
    expect(extractLicenseNumber('許諾№ 998877')).toEqual({
      licenseNumber: '998877',
      agency: 'labelled',
    });
  });

  it('reads the English-labelled form used on EN clip channels', () => {
    expect(extractLicenseNumber('Permission No.: VSPO-4242')).toEqual({
      licenseNumber: 'VSPO-4242',
      agency: 'labelled',
    });
    expect(extractLicenseNumber('license number: abc-99')).toEqual({
      licenseNumber: 'abc-99',
      agency: 'labelled',
    });
  });

  it('reads a bare VSpo-prefixed token with any separator', () => {
    expect(extractLicenseNumber('この動画は VSPO-0123 のもとで投稿しています')).toEqual({
      licenseNumber: 'VSPO-0123',
      agency: 'vspo',
    });
    expect(extractLicenseNumber('VSP_4567')).toEqual({
      licenseNumber: 'VSP_4567',
      agency: 'vspo',
    });
  });

  it('reads a bracketed label or a bracketed number', () => {
    // Both shapes are live on licensed channels. The deep sweep's licence
    // recheck demoted them because neither matched.
    expect(extractLicenseNumber('【元配信】\nhttps://youtu.be/41YXGfJ7XQY\n\n【許諾番号】\n10750\n\n【タグ】')).toEqual({
      licenseNumber: '10750',
      agency: 'labelled',
    });
    expect(extractLicenseNumber('登録申請提出済み\nぶいすぽっ！許諾番号「00921」')).toEqual({
      licenseNumber: '00921',
      agency: 'labelled',
    });
    expect(extractLicenseNumber('ぶいすぽっ！許諾番号：『13008』')).toEqual({
      licenseNumber: '13008',
      agency: 'labelled',
    });
  });

  it('does not read a bracketed placeholder as a licence', () => {
    expect(extractLicenseNumber('許諾番号「申請中」').licenseNumber).toBeNull();
    expect(extractLicenseNumber('【許諾番号】\n申請中です').licenseNumber).toBeNull();
  });

  it('does not read the next header or URL when the 許諾番号 section is blank', () => {
    // Templated descriptions leave the section empty; a licence would stop
    // poll-clips' recheck demoting the channel.
    expect(extractLicenseNumber('【許諾番号】\n\n【Twitter】\nhttps://x.com/a').licenseNumber).toBeNull();
    expect(extractLicenseNumber('【許諾番号】\n【YouTube】').licenseNumber).toBeNull();
    expect(extractLicenseNumber('【許諾番号】\n\nhttps://youtu.be/41YXGfJ7XQY').licenseNumber).toBeNull();
    expect(extractLicenseNumber('許諾番号）\nhttps://x').licenseNumber).toBeNull();
    expect(extractLicenseNumber('許諾番号\n\nhttps://x.com/a').licenseNumber).toBeNull();
    expect(extractLicenseNumber('【許諾番号】\n\n【2026年まとめ】\n元配信 https://youtu.be/AAAAAAAAAAA').licenseNumber).toBeNull();
  });

  it('stays linear on a long whitespace run after the label', () => {
    // Descriptions are uploader-controlled and parsed inline during ingest;
    // overlapping optional whitespace runs once backtracked as O(n^4).
    const started = performance.now();
    expect(extractLicenseNumber(`許諾番号${' '.repeat(240)}`).licenseNumber).toBeNull();
    expect(performance.now() - started).toBeLessThan(50);
  });

  it('needs the digit inside the 32-character value it captures', () => {
    expect(extractLicenseNumber(`許諾番号: ${'A'.repeat(33)}1`).licenseNumber).toBeNull();
    expect(extractLicenseNumber(`許諾番号: ${'A'.repeat(31)}1`).licenseNumber).toBe(`${'A'.repeat(31)}1`);
  });

  it('does not mistake dates, timestamps or view counts for a licence', () => {
    // The whole reason the patterns are anchored on a label or a distinctive
    // prefix: a bare \d{4,} would match all of these.
    expect(extractLicenseNumber('2026/07/25 の配信より').licenseNumber).toBeNull();
    expect(extractLicenseNumber('00:12:34 名場面').licenseNumber).toBeNull();
    expect(extractLicenseNumber('登録者 120000 人ありがとう').licenseNumber).toBeNull();
  });

  it('returns nulls rather than throwing on empty input', () => {
    expect(extractLicenseNumber(null)).toEqual({ licenseNumber: null, agency: null });
    expect(extractLicenseNumber('')).toEqual({ licenseNumber: null, agency: null });
  });
});

describe('parseClipDescription', () => {
  it('marks licensed only when BOTH halves are present', () => {
    const both = parseClipDescription('許諾番号: VSP-01234\n元配信: https://youtu.be/dQw4w9WgXcQ');
    expect(both.licensed).toBe(true);
    expect(both.sourceVideoId).toBe('dQw4w9WgXcQ');
    expect(both.licenseNumber).toBe('VSP-01234');

    expect(parseClipDescription('元配信: https://youtu.be/dQw4w9WgXcQ').licensed).toBe(false);
    expect(parseClipDescription('許諾番号: VSP-01234').licensed).toBe(false);
  });

  it('still surfaces the source id when the licence is unrecognised', () => {
    // A wrong guess at the 許諾番号 format must degrade to "ingestable but
    // unverified", never to "silently dropped".
    const parsed = parseClipDescription('出典 https://youtu.be/dQw4w9WgXcQ');
    expect(parsed.sourceVideoId).toBe('dQw4w9WgXcQ');
    expect(parsed.licenseNumber).toBeNull();
    expect(parsed.licensed).toBe(false);
  });
});

describe('assessClipChannel', () => {
  const licensed = (n: number) =>
    `許諾番号: VSP-0${n}\n元配信: https://youtu.be/dQw4w9WgXc${n}`;

  it('accepts a channel whose uploads mostly carry a licence', () => {
    const result = assessClipChannel([licensed(1), licensed(2), licensed(3), 'お知らせです']);
    expect(result.licensed).toBe(true);
    expect(result.licensedCount).toBe(3);
    expect(result.licenseNumber).toBe('VSP-01');
    expect(result.agency).toBe('labelled');
  });

  it('tolerates non-clip uploads mixed in', () => {
    // Real clip channels post announcements and compilations. Demanding a
    // majority would reject them.
    const result = assessClipChannel([
      licensed(1),
      'メンバー限定のお知らせ',
      licensed(2),
      'ライブ配信のアーカイブです',
      'コメント返し',
    ]);
    expect(result.licensedCount).toBe(2);
    expect(result.licensed).toBe(true); // 2/5 = 0.4, exactly the threshold
  });

  it('rejects a channel that merely links streams without a licence', () => {
    const result = assessClipChannel([
      '元配信 https://youtu.be/AAAAAAAAAAA',
      '元配信 https://youtu.be/BBBBBBBBBBB',
      '元配信 https://youtu.be/CCCCCCCCCCC',
    ]);
    expect(result.licensed).toBe(false);
    expect(result.licensedCount).toBe(0);
  });

  it('refuses to judge on too small a sample', () => {
    expect(assessClipChannel([licensed(1)]).licensed).toBe(false);
    expect(assessClipChannel([]).licensed).toBe(false);
  });
});

describe('Twitch source clips', () => {
  it('accepts the reported Akari clip without requiring a YouTube source', () => {
    expect(parseClipDescription('ぶいすぽっ！許諾番号：12712\n原视频：\n最高ランクダイヤ CRカップやる気あります\nhttps://www.twitch.tv/videos/2870300563')).toEqual({
      licenseNumber: '12712', agency: 'labelled', sourceVideoId: '2870300563',
      sourcePlatform: 'twitch', licensed: true,
    });
  });
  it('keeps the first source across platforms and accepts VOD timestamps', () => {
    expect(extractClipSource('https://www.twitch.tv/videos/2870300563?t=1h2m3s\nhttps://youtu.be/dQw4w9WgXcQ'))
      .toEqual({ platform: 'twitch', videoId: '2870300563' });
    expect(extractClipSource('https://youtu.be/dQw4w9WgXcQ\nhttps://www.twitch.tv/videos/2870300563'))
      .toEqual({ platform: 'youtube', videoId: 'dQw4w9WgXcQ' });
    expect(extractClipSource('元配信：https://www.twitch.tv/videos/2870300563'))
      .toEqual({ platform: 'twitch', videoId: '2870300563' });
    expect(extractClipSource('(https://m.twitch.tv/videos/2870300563)'))
      .toEqual({ platform: 'twitch', videoId: '2870300563' });
  });
  it.each([
    'https://twitch.tv/akarin', 'https://clips.twitch.tv/FakeClip',
    'https://twitch.tv/akarin/clip/FakeClip', 'https://eviltwitch.tv/videos/2870300563',
    'https://twitch.tv.example.com/videos/2870300563',
    'https://example.com/twitch.tv/videos/2870300563',
    'https://twitch.tv/videos/2870300563abc', 'https://twitch.tv/videos/0',
  ])('does not accept a non-VOD source: %s', (url) => {
    expect(extractClipSource(url)).toBeNull();
  });
  it('recognizes licensed Twitch-source samples during channel discovery', () => {
    const sample = '許諾番号：12712\nhttps://www.twitch.tv/videos/2870300563';
    expect(assessClipChannel([sample, sample, sample])).toMatchObject({ licensed: true, licensedCount: 3 });
  });
});
