/**
 * Kana / romaji / abbreviation aliases for game names.
 *
 * `stream_classification.game_canonical` is what the LLM writes, and it
 * normalises to English: 845 of the 873 distinct values are pure ASCII, with
 * a grand total of 4 containing kanji and 1 containing katakana. So the
 * corpus holds "Monster Hunter Wilds" and never モンハン — which means a
 * Japanese-typing viewer had no way to reach it. `game_canonical ILIKE
 * '%モンハン%'` matches nothing, today and after any amount of backfill,
 * because the Japanese form is simply not in the column.
 *
 * The fix has to live on the query side: translate what the user typed into
 * the canonical English names it denotes, then match those. Same shape as
 * `GROUP_ALIASES` in `@/lib/groups`, which does this for agency names.
 *
 * `canonical` is matched as a SUBSTRING of the game name, not an exact
 * value. That's deliberate and load-bearing: モンハン has to reach all five
 * Monster Hunter titles in the corpus (Wilds / World / World: Iceborne /
 * Rise / Rise: Sunbreak), and ポケモン all six Pokémon entries. One alias
 * row per series, not per title.
 *
 * Kept free of Drizzle imports so the client-side autocomplete index can use
 * it — same constraint as `./categories` and `./game-filters`.
 */

import { nfkc } from '@/lib/nfkc';

/**
 * Fold the differences an IME leaves behind, so one spelling per alias is
 * enough:
 *
 *   - NFKC collapses full-width latin (ＡＰＥＸ → APEX) and half-width
 *     katakana (ﾓﾝﾊﾝ → モンハン) onto their canonical forms.
 *   - Hiragana is shifted onto katakana (もんはん → モンハン), because which
 *     one you get out of an IME is a matter of whether you pressed the
 *     convert key, not a matter of meaning.
 *   - Case is folded for the latin half.
 *
 * Without this every entry below would need its hiragana twin, its katakana
 * twin, and its full-width twin — three spellings of the same word, each an
 * opportunity to forget one.
 *
 * NFKC goes through `nfkc()`, which passes the text through on the few
 * WebViews where `normalize` throws: this runs at module load for the whole
 * table, under the header search on every page.
 */
export function normalizeSearchText(value: string): string {
  return nfkc(value)
    .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .toLowerCase()
    .trim();
}

interface GameAliasEntry {
  /**
   * Substring of `game_canonical` this alias denotes. Case-insensitive, and
   * matched with ILIKE `%canonical%` on the server / `includes` on the
   * client — so "Monster Hunter" covers every title in the series.
   */
  canonical: string;
  /**
   * What a viewer might type. Write ONE spelling per form and let
   * `normalizeSearchText` cover the rest: katakana covers hiragana and
   * half-width, lower-case latin covers upper and full-width.
   *
   * Aliases must be at least 2 characters — a single character matches far
   * too much to be worth a curated row.
   */
  aliases: string[];
}

/**
 * Curated aliases, ordered roughly by how much of the archive each covers.
 *
 * Scoped to what viewers actually type: the Japanese community abbreviation
 * (モンハン, エペ, あつ森), its romaji (monhan, jantama), and the English
 * acronym (gta, dbd, tft). Deliberately omitted are aliases short or generic
 * enough to swamp an unrelated query — `mc`, `re`, `ow` on their own, and
 * anything one character long.
 */
export const GAME_ALIASES: GameAliasEntry[] = [
  { canonical: 'Apex Legends', aliases: ['エーペックス', 'エイペックス', 'エペ', 'apex', 'epe'] },
  { canonical: 'VALORANT', aliases: ['ヴァロラント', 'バロラント', 'ヴァロ', 'バロ', 'valo'] },
  {
    canonical: 'League of Legends',
    aliases: ['リーグオブレジェンズ', 'リーグ・オブ・レジェンド', 'ロル', 'lol'],
  },
  {
    canonical: 'Street Fighter',
    aliases: ['ストリートファイター', 'スト6', 'スト５', 'スパ6', 'sf6', 'sfv'],
  },
  { canonical: 'Minecraft', aliases: ['マインクラフト', 'マイクラ', 'minecra', 'maikura'] },
  {
    canonical: 'Grand Theft Auto',
    aliases: ['グランドセフトオート', 'グラセフ', 'gta', 'gta5', 'gtav'],
  },
  { canonical: 'Overwatch', aliases: ['オーバーウォッチ', 'オバウォ', 'ow2', 'owatch'] },
  { canonical: 'Genshin Impact', aliases: ['原神', 'ゲンシン', 'genshin'] },
  { canonical: 'Escape from Tarkov', aliases: ['タルコフ', 'tarkov', 'eft'] },
  { canonical: 'Counter-Strike', aliases: ['カウンターストライク', 'カンスト', 'csgo', 'cs2'] },
  { canonical: 'Monster Hunter', aliases: ['モンスターハンター', 'モンハン', 'monhan', 'mhw'] },
  { canonical: 'Mahjong Soul', aliases: ['雀魂', 'ジャンタマ', 'jantama'] },
  { canonical: 'Splatoon', aliases: ['スプラトゥーン', 'スプラ', 'supura'] },
  { canonical: 'Dead by Daylight', aliases: ['デッドバイデイライト', 'デドバ', 'dbd'] },
  { canonical: 'Call of Duty', aliases: ['コールオブデューティ', 'コルダ', 'cod'] },
  { canonical: 'PUBG', aliases: ['パブジー', 'pubg'] },
  { canonical: 'ARK', aliases: ['アークサバイバル', 'アーサバ', 'ark'] },
  { canonical: 'Rust', aliases: ['ラスト', 'rust'] },
  { canonical: 'Teamfight Tactics', aliases: ['チームファイトタクティクス', 'tft'] },
  { canonical: 'Pokémon', aliases: ['ポケモン', 'ポケットモンスター', 'pokemon', 'pokémon'] },
  { canonical: 'Stardew Valley', aliases: ['スターデューバレー', 'スタデュ', 'stardew'] },
  { canonical: 'Lethal Company', aliases: ['リーサルカンパニー', 'リーサル', 'lethal'] },
  { canonical: 'Elden Ring', aliases: ['エルデンリング', 'エルデン', 'elden'] },
  { canonical: 'Phasmophobia', aliases: ['ファスモフォビア', 'ファスモ', 'phasmo'] },
  { canonical: 'Palworld', aliases: ['パルワールド', 'パルワ', 'palworld'] },
  { canonical: 'Among Us', aliases: ['アモングアス', 'アモアス', 'amongus'] },
  {
    canonical: 'Rainbow Six',
    aliases: ['レインボーシックス', 'シージ', 'r6s', 'r6', 'siege'],
  },
  { canonical: 'Mario Kart', aliases: ['マリオカート', 'マリカ', 'mariokart'] },
  {
    canonical: 'Animal Crossing',
    aliases: ['あつまれどうぶつの森', 'どうぶつの森', 'あつ森', 'あつもり', 'どう森'],
  },
  { canonical: 'Honkai: Star Rail', aliases: ['崩壊スターレイル', 'スタレ', 'hsr'] },
  { canonical: 'Zenless Zone Zero', aliases: ['ゼンレスゾーンゼロ', 'ゼンゼロ', 'zzz'] },
  { canonical: 'Fall Guys', aliases: ['フォールガイズ', 'フォルガイ', 'fallguys'] },
  { canonical: 'Resident Evil', aliases: ['バイオハザード', 'バイオ', 'biohazard'] },
  { canonical: 'Dragon Quest', aliases: ['ドラゴンクエスト', 'ドラクエ', 'dorakue'] },
  { canonical: 'Marvel Rivals', aliases: ['マーベルライバルズ', 'マベリ', 'rivals'] },
  { canonical: 'Vampire Survivors', aliases: ['ヴァンパイアサバイバーズ', 'ヴァンサバ'] },
  { canonical: 'Wuthering Waves', aliases: ['鳴潮', 'メイチョウ', 'wuwa'] },
  { canonical: 'Shadowverse', aliases: ['シャドウバース', 'シャドバ', 'shadowverse'] },
  { canonical: '7 Days to Die', aliases: ['セブンデイズトゥダイ', 'ナナディ', '7dtd'] },
  { canonical: 'Arknights', aliases: ['アークナイツ', 'アクナイ', 'arknights'] },
  { canonical: 'Dark and Darker', aliases: ['ダークアンドダーカー', 'ダクダカ'] },
  { canonical: 'Blue Protocol', aliases: ['ブループロトコル', 'ブルプロ'] },
  { canonical: 'Detroit: Become Human', aliases: ['デトロイト', 'detroit'] },
  { canonical: 'beatmania', aliases: ['ビートマニア', '弐寺', 'ニデラ', 'iidx'] },
  { canonical: 'Overcooked', aliases: ['オーバークック', 'オバクク', 'overcooked'] },
  { canonical: 'Gartic Phone', aliases: ['ガーティックフォン', 'ガーティック', 'gartic'] },
  { canonical: 'Super Mario Party', aliases: ['マリオパーティ', 'マリパ'] },
  { canonical: 'Pikmin', aliases: ['ピクミン', 'pikmin'] },
  { canonical: 'PowerWash Simulator', aliases: ['パワーウォッシュ', 'powerwash'] },
  { canonical: 'Farming Simulator', aliases: ['ファーミングシミュレーター', 'ファミシミ'] },
  { canonical: 'Supermarket Simulator', aliases: ['スーパーマーケットシミュレーター', 'スパマ'] },
  { canonical: 'Tomodachi Life', aliases: ['トモダチコレクション', 'トモコレ'] },
  { canonical: 'Alliance of Valiant Arms', aliases: ['アヴァ', 'ava'] },
  { canonical: 'Raft', aliases: ['ラフト', 'raft'] },
  // Series with no rows in the corpus yet — inert until the classifier writes
  // one, and free to leave in: an expansion that matches nothing just adds a
  // no-op arm to the OR.
  {
    canonical: 'The Legend of Zelda',
    aliases: ['ゼルダの伝説', 'ゼルダ', 'ブレワイ', 'ティアキン', 'zelda', 'botw', 'totk'],
  },
  { canonical: 'Final Fantasy', aliases: ['ファイナルファンタジー', 'ファイファン', 'ff14', 'ffxiv'] },
  { canonical: 'Fortnite', aliases: ['フォートナイト', 'フォトナ', 'fortnite'] },
  { canonical: 'Terraria', aliases: ['テラリア', 'terraria'] },
  { canonical: 'Valheim', aliases: ['ヴァルヘイム', 'valheim'] },
];

/** Pre-normalised alias table, built once at module load. */
const NORMALIZED: ReadonlyArray<{ canonical: string; aliases: string[] }> = GAME_ALIASES.map(
  (e) => ({
    canonical: e.canonical,
    aliases: e.aliases.map(normalizeSearchText).filter((a) => a.length >= 2),
  }),
);

/**
 * Canonical game-name substrings a typed query denotes.
 *
 * An alias fires when it equals the query, appears inside it ("モンハンワイルズ"
 * still reaches モンハン), or the query is a prefix of it ("モンハ" mid-IME, "ap"
 * mid-typing). That last direction is what makes this work in an autocomplete,
 * and is safe here in a way it wouldn't be for `GROUP_ALIASES`: these are
 * curated game aliases, not generic words like "games" that would drag in a
 * whole agency. Both sides are still floored at 2 characters.
 *
 * Returns `[]` for a query that denotes nothing, so callers can skip the extra
 * SQL arms entirely.
 */
export function expandGameQuery(query: string): string[] {
  const q = normalizeSearchText(query);
  if (q.length < 2) return [];
  const out: string[] = [];
  for (const entry of NORMALIZED) {
    const hit = entry.aliases.some(
      (a) => a === q || q.includes(a) || a.startsWith(q),
    );
    if (hit && !out.includes(entry.canonical)) out.push(entry.canonical);
  }
  return out;
}
