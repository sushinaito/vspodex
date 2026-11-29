import { describe, expect, it } from 'vitest';
import {
  clampConfidence,
  detectChineseScript,
  detectClipLanguage,
  detectClipLanguageWithModel,
  mapBcp47,
  resolveChannelLanguageUpdate,
  stripNameSpans,
  voteChannelLanguage,
  type DetectLanguageResult,
} from './clip-language';

describe('clampConfidence', () => {

  it('treats an infinite value as no evidence rather than certainty', () => {
    // A ±Infinity confidence can only be a bug; certainty would skew the
    // channel vote while abstaining cannot.
    expect(clampConfidence(Infinity)).toBe(0);
    expect(clampConfidence(-Infinity)).toBe(0);
  });
});

describe('the kana-in-talent-name trap', () => {
  // The single most likely bug in the feature: ZH clippers overwhelmingly clip
  // JP talents, so a large fraction of the Chinese corpus carries kana in the
  // title — in the name. A naive "contains kana → Japanese" rule misfiles it.
  const aliases = ['兎田ぺこら', '宝鐘マリン', '一ノ瀬うるは'];

  it('classifies a Chinese clip of a Japanese talent as Chinese', () => {
    const r = detectClipLanguage({
      title: '【中文字幕】兎田ぺこら 傳說的一戰',
      aliases,
    });
    expect(r.language).toBe('zh-Hant');
  });

  it('handles the simplified variant too', () => {
    const r = detectClipLanguage({
      title: '【中文字幕】宝鐘マリン 这个游戏太难了',
      aliases,
    });
    expect(r.language).toBe('zh-Hans');
  });

  it('abstains when a Chinese marker does not identify the script variant', () => {
    const r = detectClipLanguage({ title: '【中文字幕】Pekora highlights' });
    expect(r.language).toBeNull();
  });

  it('honors explicit Chinese script markers', () => {
    expect(detectClipLanguage({ title: '[CHT] clip' }).language).toBe('zh-Hant');
    expect(detectClipLanguage({ title: '[CHS] clip' }).language).toBe('zh-Hans');
  });

  it('still gets it right when the marker is absent and only the name has kana', () => {
    // No 中文字幕 marker — this leans entirely on alias stripping plus the
    // kana ratio.
    const r = detectClipLanguage({
      title: '一ノ瀬うるは 這場比賽真的太精彩了 完整版',
      aliases,
    });
    expect(r.language).toBe('zh-Hant');
  });

  it('does not overcorrect — genuine Japanese is still Japanese', () => {
    const r = detectClipLanguage({
      title: '兎田ぺこら、伝説の一戦をふりかえる【切り抜き】',
      aliases,
    });
    expect(r.language).toBe('ja');
  });

  it('is still Japanese even with the talent name stripped out', () => {
    const r = detectClipLanguage({
      title: 'このゲーム、むずかしすぎて笑っちゃうんだけど',
      aliases,
    });
    expect(r.language).toBe('ja');
  });
});

describe('detectClipLanguage — markers', () => {
  it('classifies the reported VSPO中文 clip as Traditional Chinese despite bad metadata', () => {
    const r = detectClipLanguage({
      title: 'sumi牛大量發生是目的?【花芽すみれ】【VSPO中文】【ぶいすぽ切り抜き】',
      defaultLanguage: 'ja',
      defaultAudioLanguage: 'zxx',
      aliases: ['花芽すみれ'],
    });

    expect(r).toMatchObject({
      language: 'zh-Hant',
      source: 'heuristic',
    });
    expect(r.confidence).toBeGreaterThan(0.9);
  });

  it('recognises common bracketed Chinese-language labels', () => {
    expect(detectClipLanguage({ title: '【繁中】clip', defaultLanguage: 'ja' }).language).toBe(
      'zh-Hant',
    );
    expect(detectClipLanguage({ title: '【簡中】clip', defaultLanguage: 'ja' }).language).toBe(
      'zh-Hans',
    );
    expect(detectClipLanguage({ title: '[简中] clip', defaultLanguage: 'ja' }).language).toBe(
      'zh-Hans',
    );
    expect(
      detectClipLanguage({ title: '[Vtuber中文] 這個遊戲太難了', defaultLanguage: 'ja' }).language,
    ).toBe('zh-Hant');
  });

  it('markers outrank a conflicting metadata tag', () => {
    // defaultLanguage is often a channel-wide default the uploader set
    // once; the marker describes THIS video.
    const r = detectClipLanguage({
      title: '【中文字幕】精華',
      defaultLanguage: 'ja',
    });
    expect(r.language).toBe('zh-Hant');
    expect(r.confidence).toBeGreaterThan(0.9);
  });

  it('recognises English subtitle markers', () => {
    expect(detectClipLanguage({ title: '[EN] Pekora loses it' }).language).toBe('en');
    expect(detectClipLanguage({ title: 'Best moments (ENG SUB)' }).language).toBe('en');
    expect(detectClipLanguage({ title: 'Highlights | English Subtitles' }).language).toBe('en');
  });

  it('normalizes full-width marker text before matching', () => {
    expect(
      detectClipLanguage({
        title: '［ＥＮ］ Pekora loses it',
        defaultLanguage: 'ja',
      }).language,
    ).toBe('en');
  });

  it('recognises Korean subtitle markers', () => {
    expect(detectClipLanguage({ title: '한국어 자막 클립' }).language).toBe('ko');
  });

  it('does not treat generic clip vocabulary in description boilerplate as a subtitle marker', () => {
    const r = detectClipLanguage({
      title: 'このゲーム、むずかしすぎる',
      description: '精華と剪輯を投稿しているチャンネルです',
    });
    expect(r.language).toBe('ja');
  });

  it('ignores subtitle-like text buried in a description footer', () => {
    const r = detectClipLanguage({
      title: 'このゲーム、むずかしすぎる',
      description: `${'channel links and credits '.repeat(16)}中文字幕`,
    });
    expect(r.language).toBe('ja');
  });
});

describe('detectClipLanguage — metadata stage', () => {
  it('classifies the reported Chinese-title/Japanese-audio clip by its title metadata', () => {
    const r = detectClipLanguage({
      title: 'sumi妈妈觉得直播间的人好厉害【花芽すみれ/VSPO中文】',
      defaultLanguage: 'zh',
      defaultAudioLanguage: 'ja',
      aliases: ['花芽すみれ'],
    });

    expect(r).toMatchObject({
      language: 'zh-Hans',
      source: 'heuristic',
    });
    expect(r.confidence).toBeGreaterThan(0.9);
  });

  it('uses metadata language rather than the spoken-audio language', () => {
    const r = detectClipLanguage({
      title: 'Pekora finally beats the boss',
      defaultLanguage: 'en',
      defaultAudioLanguage: 'ja',
    });
    expect(r).toMatchObject({ language: 'en', source: 'metadata' });
  });

  it('defers kana-free Han text that conflicts with Japanese metadata to the model', () => {
    const r = detectClipLanguage({
      title: '這個遊戲真的太難了',
      defaultLanguage: 'ja',
    });

    expect(r).toMatchObject({
      language: 'zh-Hant',
      source: 'heuristic',
    });
    expect(r.confidence).toBeLessThan(0.8);
  });

  it('does not overrule Japanese metadata for one overlapping kyujitai character', () => {
    expect(
      detectClipLanguage({
        title: '日本語の勉強',
        defaultLanguage: 'ja',
      }),
    ).toMatchObject({
      language: 'ja',
      source: 'metadata',
    });
  });

  it('does not mistake ordinary Japanese prose for Traditional Chinese', () => {
    expect(
      detectClipLanguage({
        title:
          '【VCRRUST3】偶然再会したまるたけにオークション事件の真相について問いただすのせさん、暇電してうるかを弄て遊ぶうるはｗ【一ノ瀬うるは、橘ひなの、白波らむね、うるか、ぶいすぽっ！】',
        defaultLanguage: 'ja',
      }),
    ).toMatchObject({
      language: 'ja',
      source: 'metadata',
    });
  });

  it('does not let Japanese description boilerplate overrule Japanese metadata', () => {
    expect(
      detectClipLanguage({
        title: 'ひなーのが大好きなのは',
        description: '許諾番号：10916。動画編集案件募集中。お気軽にお問い合わせください。',
        defaultLanguage: 'ja',
      }),
    ).toMatchObject({
      language: 'ja',
      source: 'metadata',
    });
  });

  it('resolves a bare zh tag by inspecting the script', () => {
    expect(detectClipLanguage({ title: '這個遊戲太難了', defaultLanguage: 'zh' }).language).toBe('zh-Hant');
    expect(detectClipLanguage({ title: '这个游戏太难了', defaultLanguage: 'zh' }).language).toBe('zh-Hans');
  });

  it('abstains when a bare zh metadata tag has no script evidence', () => {
    expect(detectClipLanguage({ title: 'Pekora clip', defaultLanguage: 'zh' }).language).toBeNull();
  });

  it('honours an explicit region tag without guessing', () => {
    expect(detectClipLanguage({ title: 'x', defaultLanguage: 'zh-TW' }).language).toBe('zh-Hant');
    expect(detectClipLanguage({ title: 'x', defaultLanguage: 'zh-CN' }).language).toBe('zh-Hans');
  });
});

describe('detectClipLanguage — script fallback', () => {
  it('reads plain English', () => {
    expect(detectClipLanguage({ title: 'She finally beat the final boss' }).language).toBe('en');
  });

  it('reads Korean', () => {
    expect(detectClipLanguage({ title: '이 게임 너무 어려워' }).language).toBe('ko');
  });

  it('does not let emoji dilute an otherwise clear Japanese signal', () => {
    const title = `すごい${'🔥'.repeat(12)}`;
    expect(detectClipLanguage({ title }).language).toBe('ja');
  });

  it('flags Han-only text with no script markers as low confidence', () => {
    // Shared characters, no way to tell Hant from Hans, not enough kana for
    // Japanese. The channel vote should discount this sample heavily.
    const r = detectClipLanguage({ title: '最強' });
    expect(r.confidence).toBeLessThan(0.5);
  });

  it('leaves kana-free Japanese for the statistical fallback', () => {
    // Japanese kyūjitai overlap the traditional-Chinese set (語 vs 语), so a
    // Japanese title written entirely in kanji has no signal separating it
    // from Chinese. The statistical wrapper corrects decisive cases and
    // abstains when its Japanese/Chinese margin is too small.
    expect(detectClipLanguage({ title: '日本語' }).language).toBe('zh-Hant');
  });
});

describe('detectClipLanguageWithModel', () => {
  it('uses the model for Chinese text carrying a stale Japanese metadata default', async () => {
    const result = await detectClipLanguageWithModel(
      {
        title: '這個遊戲真的太難了',
        defaultLanguage: 'ja',
      },
      async () => [
        { language: 'zh', confidence: 0.82 },
        { language: 'ja', confidence: 0.18 },
      ],
    );

    expect(result).toMatchObject({
      language: 'zh-Hant',
      source: 'model',
    });
  });

  it('uses a decisive model result for otherwise ambiguous Han-only text', async () => {
    const result = await detectClipLanguageWithModel({ title: '日本語' }, async () => [
      { language: 'ja', confidence: 0.77 },
      { language: 'zh', confidence: 0.23 },
    ]);

    expect(result).toMatchObject({
      language: 'ja',
      source: 'model',
    });
  });

  it('abstains when the model cannot separate Japanese from Chinese', async () => {
    const result = await detectClipLanguageWithModel({ title: '最強' }, async () => [
      { language: 'zh', confidence: 0.53 },
      { language: 'ja', confidence: 0.46 },
    ]);

    expect(result.language).toBeNull();
  });

  it('degrades to abstention when the optional model cannot load', async () => {
    const result = await detectClipLanguageWithModel({ title: '最強' }, async () => {
      throw new Error('model unavailable');
    });

    expect(result.language).toBeNull();
    expect(result.confidence).toBe(0);
  });

  it('clamps a predictor confidence above 1 before it can reach the database', async () => {
    // The exact value the bundled fastText model returned in production.
    const result = await detectClipLanguageWithModel({ title: '日本語' }, async () => [
      { language: 'ja', confidence: 1.0000100135803223 },
      { language: 'zh', confidence: 0 },
    ]);

    expect(result).toMatchObject({ language: 'ja', source: 'model', confidence: 1 });
    expect(result.confidence).toBeLessThanOrEqual(1);
  });

  it('abstains on a NaN predictor confidence instead of persisting it', async () => {
    const result = await detectClipLanguageWithModel({ title: '日本語' }, async () => [
      { language: 'ja', confidence: NaN },
    ]);

    expect(result.language).toBeNull();
    expect(result.confidence).toBe(0);
  });
});

describe('stripNameSpans', () => {
  it('removes bracket groups', () => {
    expect(stripNameSpans('【中文字幕】本体').trim()).toBe('本体');
    expect(stripNameSpans('「引用」残り').trim()).toBe('残り');
    expect(stripNameSpans('[EN] rest').trim()).toBe('rest');
  });

  it('removes aliases longest-first so no fragment survives', () => {
    // "Towa" alone would match inside "Tokoyami Towa" and leave "Tokoyami "
    // behind if the shorter alias ran first.
    const out = stripNameSpans('Tokoyami Towa is live', ['Towa', 'Tokoyami Towa']);
    expect(out).not.toContain('Tokoyami');
    expect(out).not.toContain('Towa');
  });

  it('ignores one-character aliases that would shred the text', () => {
    expect(stripNameSpans('this is fine', ['a'])).toBe('this is fine');
  });
});

describe('detectChineseScript', () => {
  it('separates the two scripts', () => {
    expect(detectChineseScript('這個學會發現實在')).toBe('zh-Hant');
    expect(detectChineseScript('这个学会发现实在')).toBe('zh-Hans');
  });

  it('returns null when there is nothing exclusive to go on', () => {
    expect(detectChineseScript('最強')).toBeNull();
    expect(detectChineseScript('hello')).toBeNull();
  });

  it('does not score merged characters at all', () => {
    // 后 / 只 / 台 / 里 / 表 / 松 / 干 are simplified forms whose glyphs are
    // ALSO valid traditional characters with distinct meanings. If they were
    // in the simplified set, ordinary traditional text containing them would
    // be misread as simplified — so they are excluded entirely and this
    // string yields no verdict rather than a wrong one.
    expect(detectChineseScript('后只台里表松干')).toBeNull();
  });

  it('reads traditional text that also contains merged glyphs', () => {
    // 學 and 會 are traditional-exclusive and carry the verdict; 只 and 后
    // contribute nothing either way.
    expect(detectChineseScript('後面只有學會')).toBe('zh-Hant');
  });
});

describe('mapBcp47', () => {
  it('maps the tags YouTube actually emits', () => {
    expect(mapBcp47('ja')).toBe('ja');
    expect(mapBcp47('ja-JP')).toBe('ja');
    expect(mapBcp47('en-US')).toBe('en');
    expect(mapBcp47('ko')).toBe('ko');
    expect(mapBcp47('zh-Hant-TW')).toBe('zh-Hant');
    expect(mapBcp47('zh-SG')).toBe('zh-Hans');
    expect(mapBcp47('zh')).toBe('zh');
  });

  it('returns null for absent or unsupported tags', () => {
    expect(mapBcp47(null)).toBeNull();
    expect(mapBcp47('')).toBeNull();
    expect(mapBcp47('de')).toBeNull();
  });
});

describe('voteChannelLanguage', () => {
  const r = (language: DetectLanguageResult['language'], confidence: number): DetectLanguageResult => ({
    language,
    source: 'heuristic',
    confidence,
  });

  it('calls a clearly monolingual channel', () => {
    const vote = voteChannelLanguage([r('ja', 0.8), r('ja', 0.75), r('ja', 0.9), r('en', 0.6)]);
    expect(vote.language).toBe('ja');
    expect(vote.confidence).toBeGreaterThan(0.5);
  });

  it('moves the affected channel from an automatic Japanese prior to Traditional Chinese', () => {
    const titles = [
      'sumi牛大量發生是目的?【花芽すみれ】【VSPO中文】【ぶいすぽ切り抜き】',
      '認為婚禮是可有可無的sumire【花芽すみれ】【VSPO中文】【ぶいすぽ切り抜き】',
      '當過巫女的sumire【花芽すみれ】【VSPO中文】【ぶいすぽ切り抜き】',
    ];
    const vote = voteChannelLanguage(
      titles.map((title) =>
        detectClipLanguage({
          title,
          defaultLanguage: 'ja',
          aliases: ['花芽すみれ'],
        }),
      ),
    );

    expect(resolveChannelLanguageUpdate('ja', 'metadata', vote)).toMatchObject({
      language: 'zh-Hant',
      source: 'heuristic',
    });
  });

  it('lets one high-confidence sample outweigh several ambiguous ones', () => {
    // A 【中文字幕】 title at 0.95 beats three Han-only guesses at 0.3.
    const vote = voteChannelLanguage([
      { language: 'zh-Hant', source: 'heuristic', confidence: 0.95 },
      r('ja', 0.3),
      r('ja', 0.3),
      r('ja', 0.3),
    ]);
    expect(vote.language).toBe('zh-Hant');
  });

  it('declines to call a split channel', () => {
    const vote = voteChannelLanguage([r('ja', 0.7), r('en', 0.7), r('zh-Hant', 0.7)]);
    expect(vote.language).toBeNull();
  });

  it('declines to call an exact weighted tie', () => {
    const vote = voteChannelLanguage([r('ja', 0.7), r('ja', 0.7), r('en', 0.7), r('en', 0.7)]);
    expect(vote.language).toBeNull();
  });

  it('declines on too small a sample', () => {
    expect(voteChannelLanguage([r('ja', 0.9), r('ja', 0.9)]).language).toBeNull();
  });

  it('counts only classified samples toward the minimum', () => {
    const unknown: DetectLanguageResult = {
      language: null,
      source: 'model',
      confidence: 0,
    };
    expect(voteChannelLanguage([r('ja', 0.9), unknown, unknown]).language).toBeNull();
  });

  it('reports metadata provenance when any sample was uploader-declared', () => {
    const vote = voteChannelLanguage([
      { language: 'ja', source: 'metadata', confidence: 0.9 },
      r('ja', 0.8),
      r('ja', 0.8),
    ]);
    expect(vote.source).toBe('metadata');
  });

  it('derives provenance from the winning language rather than a losing sample', () => {
    const vote = voteChannelLanguage([
      { language: 'ja', source: 'metadata', confidence: 0.9 },
      { language: 'en', source: 'model', confidence: 0.85 },
      { language: 'en', source: 'model', confidence: 0.85 },
    ]);
    expect(vote.language).toBe('en');
    expect(vote.source).toBe('model');
  });
});

describe('resolveChannelLanguageUpdate', () => {
  const vote = {
    language: 'ja' as const,
    source: 'model' as const,
    confidence: 0.82,
    sampleCount: 6,
  };

  it('replaces an automatic channel verdict with fresh evidence', () => {
    expect(resolveChannelLanguageUpdate('zh-Hant', 'heuristic', vote)).toEqual(vote);
  });

  it('never replaces a manual channel verdict', () => {
    expect(resolveChannelLanguageUpdate('zh-Hant', 'manual', vote)).toBeNull();
  });

  it('clears an automatic verdict when a full sample is genuinely split', () => {
    expect(
      resolveChannelLanguageUpdate('zh-Hant', 'heuristic', {
        language: null,
        source: null,
        confidence: 0.5,
        sampleCount: 6,
      }),
    ).toEqual({
      language: null,
      source: null,
      confidence: 0.5,
      sampleCount: 6,
    });
  });
});
