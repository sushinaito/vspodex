import { describe, it, expect } from 'vitest';
import { classifyTopic, isFreeChatTitle } from './topic';

const noText = (gameNameRaw: string | null) => ({
  title: '',
  description: null,
  gameNameRaw,
});

describe('classifyTopic — Twitch game_name path', () => {
  it('maps "Apex Legends" to apex', () => {
    expect(classifyTopic(noText('Apex Legends'))).toBe('apex');
  });

  it('maps lower-case "apex legends" to apex (case-insensitive)', () => {
    expect(classifyTopic(noText('apex legends'))).toBe('apex');
  });

  it('maps Splatoon sequels to the same slug', () => {
    expect(classifyTopic(noText('Splatoon 3'))).toBe('splatoon');
    expect(classifyTopic(noText('Splatoon 2'))).toBe('splatoon');
  });

  it("maps Twitch's full Rainbow Six name", () => {
    expect(classifyTopic(noText("Tom Clancy's Rainbow Six Siege"))).toBe('rainbow-six');
  });

  it('returns null for unknown Twitch categories WITHOUT falling back to title regex', () => {
    // A "Stardew Valley" stream titled with karaoke keywords should NOT be
    // tagged karaoke — the upstream Twitch answer is authoritative.
    const result = classifyTopic({
      title: '歌枠 listening to BGM',
      description: null,
      gameNameRaw: 'Stardew Valley',
    });
    expect(result).toBeNull();
  });
});

describe('classifyTopic — title regex path (no upstream signal)', () => {
  const fromTitle = (title: string) => ({ title, description: null, gameNameRaw: null });

  it('matches APEX as a word, not as a substring', () => {
    expect(classifyTopic(fromTitle('【APEX】 day 100'))).toBe('apex');
    // "apexample" should NOT match — but JS regex `\b` does word boundary on
    // ASCII so "apex" inside a longer word like "apexample" would NOT match
    // either ("p" to "a" is letter-letter, so \b doesn't fire). Confirmed:
    expect(classifyTopic(fromTitle('apexample stream'))).toBeNull();
  });

  it('matches Japanese "エーペックス"', () => {
    expect(classifyTopic(fromTitle('エーペックスやります'))).toBe('apex');
  });

  it('matches VALORANT and the VALO short form', () => {
    expect(classifyTopic(fromTitle('VALORANT ranked'))).toBe('valorant');
    expect(classifyTopic(fromTitle('VALO with friends'))).toBe('valorant');
    expect(classifyTopic(fromTitle('ヴァロやる'))).toBe('valorant');
  });

  it('matches Splatoon but NOT スプライト (sprite) — negative lookahead', () => {
    expect(classifyTopic(fromTitle('スプラ3 ガチマ'))).toBe('splatoon');
    expect(classifyTopic(fromTitle('スプライトを飲む配信'))).toBeNull();
  });

  it('matches SF6 / スト6 / ストリートファイター', () => {
    expect(classifyTopic(fromTitle('【SF6】格ゲー初心者'))).toBe('sf6');
    expect(classifyTopic(fromTitle('スト6練習中'))).toBe('sf6');
    expect(classifyTopic(fromTitle('ストリートファイター6'))).toBe('sf6');
  });

  it('matches スト６ with full-width digit (Japanese title convention)', () => {
    // Regression: 紫宮るな's stream gAkaS_sTJvU titled
    //   「【 スト６】かわいこちゃん見学のじゃ【 ぶいすぽっ！/紫宮るな 】」
    // uses U+FF16 (full-width ６), which the original /スト6/ pattern missed.
    // YouTube VTuber titles routinely use full-width digits inside 【 】 chrome,
    // so half-width-only matching left topic_slug=null on these rows.
    expect(classifyTopic(fromTitle('【 スト６】かわいこちゃん見学のじゃ'))).toBe('sf6');
    expect(classifyTopic(fromTitle('スト６ ランクマ'))).toBe('sf6');
  });

  it('matches Minecraft / マイクラ', () => {
    expect(classifyTopic(fromTitle('Minecraft survival'))).toBe('minecraft');
    expect(classifyTopic(fromTitle('マイクラ建築'))).toBe('minecraft');
  });

  it('matches R6 / R6S / レインボーシックス', () => {
    expect(classifyTopic(fromTitle('R6S ranked'))).toBe('rainbow-six');
    expect(classifyTopic(fromTitle('R6 with squad'))).toBe('rainbow-six');
    expect(classifyTopic(fromTitle('レインボーシックス シージ'))).toBe('rainbow-six');
  });

  it('matches 雀魂 / じゃんたま / 麻雀 / mahjong', () => {
    // Regression: 漢気リーグ-class 雀魂 tournaments lost their game when the LLM
    // bucketed them as generic events. Title-level detection backstops that.
    expect(classifyTopic(fromTitle('【雀魂】ランク戦のじゃ'))).toBe('mahjong');
    expect(classifyTopic(fromTitle('じゃんたまで勝ちたい'))).toBe('mahjong');
    expect(classifyTopic(fromTitle('麻雀やります'))).toBe('mahjong');
    expect(classifyTopic(fromTitle('Mahjong Soul ranked'))).toBe('mahjong');
  });

  it('matches karaoke patterns', () => {
    expect(classifyTopic(fromTitle('歌枠！'))).toBe('karaoke');
    expect(classifyTopic(fromTitle('カラオケ配信'))).toBe('karaoke');
    expect(classifyTopic(fromTitle('うた枠です'))).toBe('karaoke');
    expect(classifyTopic(fromTitle('karaoke night'))).toBe('karaoke');
  });

  it('returns the FIRST matching slug when multiple rules could apply', () => {
    // "歌枠 with Apex BGM" — apex precedes karaoke in TITLE_RULES order.
    expect(classifyTopic(fromTitle('歌枠 with Apex BGM'))).toBe('apex');
  });

  it('returns null when no rule matches', () => {
    expect(classifyTopic(fromTitle('雑談配信'))).toBeNull();
    expect(classifyTopic(fromTitle(''))).toBeNull();
  });
});

describe('isFreeChatTitle', () => {
  it('matches English "free chat" spellings (any casing, spacing)', () => {
    expect(isFreeChatTitle('Free chat')).toBe(true);
    expect(isFreeChatTitle('FREE CHAT💙【白波らむね/ぶいすぽ】')).toBe(true);
    expect(isFreeChatTitle('✧୨୧ Free Chat ୨୧✧')).toBe(true);
    expect(isFreeChatTitle('freechat')).toBe(true);
    expect(isFreeChatTitle('【free chat】schedule 04.27~05.03')).toBe(true);
  });

  it('matches a fan-name interpolated between Free…Chat', () => {
    // 紫宮るな's room: "Free" + "しのみん" (fan name) + "Chat".
    expect(isFreeChatTitle('🌙FreeしのみんChat🐾')).toBe(true);
  });

  it('matches the Japanese spellings', () => {
    expect(isFreeChatTitle('フリーチャット')).toBe(true);
    expect(isFreeChatTitle('フリーチャット🍒✨')).toBe(true);
    expect(isFreeChatTitle('フリチャ👾💤')).toBe(true);
    expect(isFreeChatTitle('- フリフリチャット -')).toBe(true);
    expect(isFreeChatTitle('かやく庫（フリーチャット）')).toBe(true);
    expect(isFreeChatTitle('雑談所')).toBe(true);
  });

  it('does NOT match 集会所 gameplay titles (Monster Hunter hub / metaphor)', () => {
    // 集会所 is Monster Hunter's in-game gathering hub and shows up
    // metaphorically in APEX titles — these are real game streams, not
    // free-chat rooms, so the detector must leave them alone.
    expect(
      isFreeChatTitle('【モンスターハンターワイルズ】今更はじめての集会所！！'),
    ).toBe(false);
    expect(isFreeChatTitle('【APEX】こちら迷えるD4底ペロ勢集会所💎7557-')).toBe(false);
  });

  it('is falsy for empty / null / unrelated titles', () => {
    expect(isFreeChatTitle('')).toBe(false);
    expect(isFreeChatTitle(null)).toBe(false);
    expect(isFreeChatTitle(undefined)).toBe(false);
    expect(isFreeChatTitle('APEX ランクマ')).toBe(false);
    expect(isFreeChatTitle('雑談配信')).toBe(false); // 雑談 alone is not a free-chat room
  });
});

describe('classifyTopic — free-chat path', () => {
  it('returns "freechat" from the title before any game signal', () => {
    expect(
      classifyTopic({ title: '🌙FreeしのみんChat🐾', description: null, gameNameRaw: null }),
    ).toBe('freechat');
  });

  it('beats a sensitivity-footer game name in the description', () => {
    // The bug: free-chat rooms carry "APEX:0.4 / VALORANT:0.126" device
    // footers, which the description fallback was tagging as apex/valorant.
    expect(
      classifyTopic({
        title: 'フリーチャット',
        description: 'マウス感度 DPI:3200 APEX:0.4 VALORANT:0.126 Splatoon:3.5',
        gameNameRaw: null,
      }),
    ).toBe('freechat');
  });

  it('does not hijack a 集会所 gameplay stream', () => {
    expect(
      classifyTopic({
        title: '【モンスターハンターワイルズ】今更はじめての集会所！！',
        description: null,
        gameNameRaw: null,
      }),
    ).toBeNull();
  });
});

describe('classifyTopic — description fallback', () => {
  it('falls through to description when title yields nothing', () => {
    expect(
      classifyTopic({
        title: '【LIVE】',
        description: '今日はAPEXやります！',
        gameNameRaw: null,
      }),
    ).toBe('apex');
  });

  it('does not run on null description', () => {
    expect(
      classifyTopic({ title: '【LIVE】', description: null, gameNameRaw: null }),
    ).toBeNull();
  });

  it('skips descriptions over 2000 chars', () => {
    const huge = 'APEX'.padEnd(2500, ' ');
    expect(
      classifyTopic({ title: '【LIVE】', description: huge, gameNameRaw: null }),
    ).toBeNull();
  });

  it('title takes precedence over description', () => {
    // If title matches APEX and description matches Minecraft, title wins.
    expect(
      classifyTopic({
        title: 'APEX練習',
        description: 'Minecraftはまた今度',
        gameNameRaw: null,
      }),
    ).toBe('apex');
  });
});
