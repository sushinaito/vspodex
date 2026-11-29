/**
 * Stream topic classifier — runs at ingest time inside applyChannelSnapshot.
 *
 * Three sources, in descending order of trust:
 *
 *   1. `gameNameRaw` — Twitch's helix/streams `game_name` is authoritative for
 *      Twitch live broadcasts. When set, we map it via a small lookup table.
 *
 *   2. Title keyword regex — for YouTube and for Twitch rows without a
 *      category set (rare; broadcasters who never picked a category). Same
 *      slugs the UI exposes today (see GAME_FILTERS).
 *
 *   3. Description keyword regex — last resort, only if title didn't match.
 *      Helps for terse YouTube titles like "【LIVE】" where the actual game
 *      is named in the description body.
 *
 * Returns the slug string, or null if no rule matched. Callers persist this
 * to `stream.topic_slug`.
 *
 * The slug taxonomy is intentionally text (not a TS enum / pgEnum) so adding
 * a new slug is a code-only change — no migration. The list lives alongside
 * `GAME_FILTERS` in apps/web/lib/streams/game-filters.ts; this module owns
 * the classification rules, that one owns the UI labels.
 */

/**
 * Map an upstream Twitch `game_name` to one of our slugs. Case-insensitive.
 * Add aliases (sequels, regional titles) as additional keys.
 */
const TWITCH_GAME_NAME_TO_SLUG: Record<string, string> = {
  'apex legends': 'apex',
  valorant: 'valorant',
  splatoon: 'splatoon',
  'splatoon 2': 'splatoon',
  'splatoon 3': 'splatoon',
  'street fighter 6': 'sf6',
  'street fighter v': 'sf6',
  minecraft: 'minecraft',
  "tom clancy's rainbow six siege": 'rainbow-six',
  'rainbow six siege': 'rainbow-six',
  'rainbow six': 'rainbow-six',
  // Twitch has a "Music" category but no specific karaoke one; karaoke streams
  // typically come through with title cues, so we leave it to the title regex.
};

interface TopicRule {
  slug: string;
  pattern: RegExp;
}

/**
 * Title (and description) classifier rules. Order matters — the FIRST match
 * wins, which mirrors the previous query-time behavior where only one
 * `gameMatchPattern` ran per request. If two slugs would otherwise both
 * match (e.g. a karaoke stream titled "歌枠 with Apex BGM"), the first rule
 * in this list takes the row.
 *
 * Patterns use JavaScript regex `\b` for ASCII word boundaries, but for
 * Japanese tokens we don't need word boundaries because the surrounding
 * characters are reliably non-Latin (the keyword stops at the first non-CJK
 * character either way). The previous Postgres-side rules used `\y` because
 * Postgres ARE treats `\b` as backspace; that footgun does not apply here.
 */
/**
 * Exported so event-detection.ts can reject hashtags that look like game/
 * category labels rather than event anchors (#APEX, #VALORANT, …). Single
 * source of truth: if topic.ts knows a string IS a game, the hashtag
 * detector should know not to promote it to an event.
 */
export const TOPIC_TITLE_RULES: ReadonlyArray<TopicRule> = [
  { slug: 'apex',        pattern: /\bAPEX\b|エーペックス/i },
  { slug: 'valorant',    pattern: /\bVALORANT\b|\bVALO\b|ヴァロラント|ヴァロ/i },
  { slug: 'splatoon',    pattern: /スプラ(?!イト)|Splatoon/i },
  { slug: 'sf6',         pattern: /\bSF6\b|スト[6６]|ストリートファイター/i },
  { slug: 'minecraft',   pattern: /マイクラ|Minecraft/i },
  { slug: 'rainbow-six', pattern: /\bR6S?\b|レインボーシックス/i },
  // 雀魂 (Mahjong Soul) / じゃんたま / 麻雀 — VSpo plays a lot of 雀魂, often in
  // titled tournaments (漢気リーグ, 雀魂女傑戦) where the LLM used to bucket the
  // stream as a generic event and drop the game. Title is the trusted signal.
  { slug: 'mahjong',     pattern: /雀魂|じゃんたま|ジャンタマ|麻雀|\bmahjong\b/i },
  // Dropped the bare `歌` catch-all — too greedy as a description fallback.
  // A 歌 anywhere in a description (e.g. credit-footer "OP楽曲" links, a
  // chat-stream host saying 好きな歌の話) was flipping unrelated streams to
  // `karaoke`, which then surfaced "歌枠" chips on tournaments and watch-
  // alongs. The remaining patterns are unambiguous singing markers.
  { slug: 'karaoke',     pattern: /歌枠|うた枠|カラオケ|\bkaraoke\b/i },
];

const TITLE_RULES: TopicRule[] = [...TOPIC_TITLE_RULES];

/**
 * Topic slug for "free chat" placeholder rooms. Lives here (not in
 * GAME_FILTERS) because it's a content-type marker, not a game; the web
 * layer hard-codes its display label in `deriveCardGame`.
 */
export const FREE_CHAT_SLUG = 'freechat';

/**
 * Free-chat placeholder rooms — a perpetually-"scheduled" video VTubers keep
 * open as a between-streams fan chat space ("Free chat", "🌙FreeしのみんChat🐾",
 * "フリーチャット", "フリチャ", "- フリフリチャット -", …). The title is the
 * definitive signal: the room never actually broadcasts, so the description's
 * sensitivity footer ("APEX:0.4", "VALORANT:0.126") must not decide the slug —
 * without this guard the rooms get mis-tagged apex/valorant and pollute those
 * game filters.
 *
 * `free.{0,8}chat` (case-insensitive) catches "free chat" / "freechat" /
 * "Free<fanname>Chat" interpolations; the JP alternatives catch フリーチャット /
 * フリチャ(ット) / フリフリチャット. `フリチャ` also covers フリフリチャット
 * (フ-リ-チ-ャ is contiguous there) but フリー?チャット is still needed for the
 * long-vowel フリーチャット spelling.
 *
 * Deliberately EXCLUDES 集会所 ("gathering hall"): it collides with Monster
 * Hunter's in-game hub and metaphorical gameplay titles
 * (「今更はじめての集会所」「底ペロ勢集会所」), which are real game streams.
 */
const FREE_CHAT_TITLE_PATTERN = /free.{0,8}chat|フリー?チャット|フリチャ|雑談所/iu;

export function isFreeChatTitle(title: string | null | undefined): boolean {
  if (!title) return false;
  return FREE_CHAT_TITLE_PATTERN.test(title);
}

export interface ClassifyTopicArgs {
  title: string;
  description: string | null;
  gameNameRaw: string | null;
}

export function classifyTopic(args: ClassifyTopicArgs): string | null {
  // 0. Free-chat rooms — title is authoritative. Checked before the Twitch
  //    category and the description regex so a sensitivity-footer game name
  //    can't mis-slug a chat room (the example "🌙FreeしのみんChat🐾" carried
  //    "APEX:0.4" in its body and was landing as `apex`).
  if (isFreeChatTitle(args.title)) return FREE_CHAT_SLUG;

  // 1. Twitch game_name lookup — highest trust signal.
  if (args.gameNameRaw) {
    const key = args.gameNameRaw.trim().toLowerCase();
    const slug = TWITCH_GAME_NAME_TO_SLUG[key];
    if (slug) return slug;
    // Twitch returned a category we don't have a slug for. Don't fall through
    // to title regex — the upstream answer is authoritative even when it's a
    // game we don't filter on, and falling through would mis-classify (e.g.
    // a "Stardew Valley" stream titled "歌枠 listening to BGM" would get
    // tagged karaoke, which is wrong).
    return null;
  }

  // 2. Title regex — first match wins.
  for (const rule of TITLE_RULES) {
    if (rule.pattern.test(args.title)) return rule.slug;
  }

  // 3. Description regex fallback — same rules. Skip when description is
  // null or very long (>2000 chars) to avoid burning CPU on giant copy-paste
  // boilerplate, which rarely changes the answer.
  if (args.description && args.description.length <= 2000) {
    for (const rule of TITLE_RULES) {
      if (rule.pattern.test(args.description)) return rule.slug;
    }
  }

  return null;
}

/**
 * Map an LLM-emitted canonical game name to one of our slugs. Mirrors the
 * Twitch-side map but keyed off the model's English canonical names. Aliases
 * (sequels, regional titles) are included so the LLM doesn't have to guess
 * which exact spelling we expect.
 *
 * Returns null when the canonical name doesn't correspond to a slug we
 * filter on. Callers should still persist `gameCanonical` so the row is
 * useful even when the slug is null (e.g. a Stardew Valley stream gets
 * `gameCanonical = "Stardew Valley"` and `resolvedTopicSlug = null`).
 */
const CANONICAL_TO_SLUG: Record<string, string> = {
  'apex legends': 'apex',
  apex: 'apex',
  valorant: 'valorant',
  splatoon: 'splatoon',
  'splatoon 2': 'splatoon',
  'splatoon 3': 'splatoon',
  'street fighter 6': 'sf6',
  'street fighter v': 'sf6',
  'street fighter vi': 'sf6',
  minecraft: 'minecraft',
  "tom clancy's rainbow six siege": 'rainbow-six',
  'rainbow six siege': 'rainbow-six',
  'rainbow six': 'rainbow-six',
  'mahjong soul': 'mahjong',
  jantama: 'mahjong',
  mahjong: 'mahjong',
};

/** A table's own entry: inherited object keys ("constructor") are not names. */
const own = (table: Record<string, string>, key: string): string | undefined =>
  Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

export function resolveTopicSlug(canonicalName: string | null | undefined): string | null {
  if (!canonicalName) return null;
  return own(CANONICAL_TO_SLUG, canonicalName.trim().toLowerCase()) ?? null;
}

/**
 * `stream_classification.game_canonical` is free-form LLM output. Nothing in
 * the prompt makes the model spell a game the same way twice, so the column
 * drifted: a 2026-08-29 audit of all 931 distinct values found 126 redundant
 * spellings covering 2,132 of 20,955 rows — "VALORANT" vs "Valorant" (3,767
 * rows split down the middle), "R.E.P.O."/"R.E.P.O"/"REPO", JP and EN names
 * of one game ("Judge Eyes"/"Judgment"), and pre-rename titles whose every
 * row postdates the rename ("Overwatch" after OW1 was shut off). Every
 * surface that groups or filters on the column — the category index, search
 * facets, game chips, event detection — splits those rows in two.
 *
 * `normalizeGameCanonical` is the single choke point that stops the drift. It
 * folds a name to a lookup key (NFKC, case, diacritics, and all punctuation /
 * spacing removed) and maps that key to one agreed spelling. The key does the
 * mechanical work — "NieR: Automata" and "NieR:Automata" collapse without
 * needing an entry each — so the table below holds one row per GAME, not one
 * per variant, and a spelling the model invents tomorrow ("valorant!") lands
 * on the same key and is fixed for free.
 *
 * A name with no entry passes through with whitespace tidied and nothing
 * else: we cannot invent a canonical spelling for a game we have never
 * decided on, and guessing would corrupt the column it is meant to protect.
 *
 * The same function backfilled the existing rows (see
 * `apps/worker/scripts/backfill-game-canonical.ts`), so the table IS the
 * database's shape — prod is a fixed point of this function. Adding an entry
 * therefore means re-running that backfill, or old rows keep the old spelling
 * while new ones get the new.
 */
const GAME_CANONICAL_ALIASES: Record<string, string> = {
  // Spelling drift only: case, punctuation and spacing variants of one name.
  // Canonical = the spelling that already held the most rows.
  arcraiders: 'ARC Raiders',
  arksurvivalevolved: 'ARK: Survival Evolved',
  astroneer: 'Astroneer',
  bleachrebirthofsouls: 'Bleach Rebirth of Souls',
  blueprotocol: 'Blue Protocol',
  carrytheglass: 'Carry The Glass',
  darekare: 'Dare Kare',
  demonworkwalk: 'Demon Work Walk',
  devour: 'Devour',
  dontscream: 'Don\'t Scream',
  dontscreamtogether: 'Don\'t Scream Together',
  dredge: 'Dredge',
  escapefromduckov: 'Escape from Duckov',
  escapefromtarkov: 'Escape from Tarkov',
  fantasylifeithegirlwhostealstime: 'Fantasy Life i: The Girl Who Steals Time',
  festibattle: 'FestiBattle',
  goghfocuswithyouravatar: 'gogh: Focus with Your Avatar',
  guiltygearstrive: 'Guilty Gear Strive',
  hatsunemikucolorfulstage: 'Hatsune Miku: Colorful Stage!',
  humanfallflat: 'Human: Fall Flat',
  kingdomheartshd15remix: 'Kingdom Hearts HD 1.5 Remix',
  kulonikubowlup: 'KuloNiku: Bowl up!',
  kyokisanmyakuhoshifurutenpen: 'Kyoki Sanmyaku Hoshi Furu Tenpen',
  librariantidyupthearcanelibrary: 'Librarian: Tidy Up the Arcane Library',
  lifeisstrange: 'Life is Strange',
  madtown: 'MAD TOWN',
  mecchachameleon: 'MECCHA CHAMELEON',
  mechabreak: 'Mecha BREAK',
  mimesis: 'MIMESIS',
  monsterhunterworld: 'Monster Hunter: World',
  nierautomata: 'NieR:Automata',
  nihonjikobukkenkanshikyoukai: 'Nihon Jikobukken Kanshi Kyoukai',
  onepiecebountyrush: 'One Piece Bounty Rush',
  payday2: 'PAYDAY 2',
  payday3: 'PAYDAY 3',
  peak: 'PEAK',
  picopark: 'PICO PARK',
  picopark2: 'PICO PARK 2',
  pokemon: 'Pokémon',
  pokemonscarletandviolet: 'Pokémon Scarlet/Violet',
  pokemonscarletviolet: 'Pokémon Scarlet/Violet',
  pokemonlegendsza: 'Pokémon Legends: Z-A',
  pubgbattlegrounds: 'PUBG: Battlegrounds',
  pushingittogether: 'Pushing It! Together',
  pushingitwithsisyphus: 'Pushing It With Sisyphus',
  repo: 'R.E.P.O.',
  rvthereyet: 'RV There Yet?',
  silenthillf: 'Silent Hill f',
  sonicracingcrossworlds: 'Sonic Racing: Crossworlds',
  sonsoftheforest: 'Sons of the Forest',
  thefinals: 'The Finals',
  theidolmstershinycolors: 'THE IDOLM@STER Shiny Colors',
  tribenine: 'Tribe Nine',
  umigari: 'Umigari',
  unrailed: 'Unrailed!',
  valorant: 'VALORANT',
  vspoland: 'V-Spo! Land',
  wildhearts: 'Wild Hearts',
  witchit: 'Witch It!',
  zort: 'Zort',


  // Genuinely different names for one game: JP vs EN releases, pre-rename
  // titles, dropped subtitles, and hallucinated words. Each is a judgment
  // call, reviewed and approved 2026-08-29 — the trailing comment is the
  // variant it replaces and why.
  dominexarkheron: 'Arkheron', // Dominex: Arkheron — "Dominex:" is a hallucinated prefix
  bokunonatsuyasumi4setouchishounentanteidan: 'Boku no Natsuyasumi 4', // Boku no Natsuyasumi 4: Setouchi Shounen Tanteidan — full subtitle
  callofdutywarzone20: 'Call of Duty: Warzone', // Call of Duty: Warzone 2.0 — renamed back to Warzone in 2023
  cheflifearestaurantsim: 'Chef Life: A Restaurant Simulator', // Chef Life: A Restaurant Sim — abbreviated subtitle
  '51worldwidegames': 'Clubhouse Games: 51 Worldwide Classics', // 51 Worldwide Games — EU vs NA name of one game
  clubhousegames51worldwidegames: 'Clubhouse Games: 51 Worldwide Classics', // Clubhouse Games: 51 Worldwide Games — mixed NA/EU title
  cookingsimulator2bettertogether: 'Cooking Simulator 2', // Cooking Simulator 2: Better Together — DLC/edition suffix
  counterstrike: 'Counter-Strike 2', // Counter-Strike — bare form; only CS2 is live in this window
  counterstrikeglobaloffensive: 'Counter-Strike 2', // Counter-Strike: Global Offensive — CS:GO was replaced in-place by CS2 in 2023
  dragonquestmonsters3thedarkprince: 'Dragon Quest Monsters: The Dark Prince', // Dragon Quest Monsters 3: The Dark Prince — same game (DQM3)
  dragonquestxisechoesofanelusiveage: 'Dragon Quest XI S', // Dragon Quest XI S: Echoes of an Elusive Age — same Definitive Edition
  dragonquestxisechoesofanelusiveagedefinitiveedition: 'Dragon Quest XI S', // Dragon Quest XI S: Echoes of an Elusive Age - Definitive Edition — same Definitive Edition
  escapefromduckoff: 'Escape from Duckov', // Escape from Duckoff — misspelling
  thefearstofathomscratchcreek: 'Fears to Fathom: Scratch Creek', // The Fears to Fathom: Scratch Creek — stray article
  finalfantasyxivonline: 'Final Fantasy XIV', // Final Fantasy XIV Online — same MMO
  happyshumbleburgercult: 'Happy\'s Humble Burger Farm', // Happy's Humble Burger Cult — "Cult" is a hallucinated subtitle
  projectsekaicolorfulstagefeathatsunemiku: 'Hatsune Miku: Colorful Stage!', // Project SEKAI COLORFUL STAGE! feat. Hatsune Miku — JP name of the EN release
  hatsunemikuprojectdivamega39s: 'Hatsune Miku: Project DIVA Mega Mix+', // Hatsune Miku: Project DIVA Mega39's+ — JP name of the same release
  headbangersrhythmgame: 'Headbangers: Rhythm Royale', // Headbangers: rhythm game — generic placeholder subtitle
  honokurashinoniwa: 'Honogurashi no Niwa', // Hono Kurashi no Niwa, HoNoKurashiNoNiwa — rendaku spelling
  honogurashinoniwa: 'Honogurashi no Niwa', // Hono-gurashi no Niwa — hyphenation
  honoonogushinoniwa: 'Honogurashi no Niwa', // Honoo no Gushi no Niwa — mis-transliteration
  honoshigurashinoniwa: 'Honogurashi no Niwa', // Honoshigurashi no Niwa — mis-transliteration
  're地獄銭湯': 'Jigoku Sento RE:', // RE:地獄銭湯 — JP title of the Restored Edition
  rejigokusento: 'Jigoku Sento RE:', // Re: Jigoku Sento — RE: = Restored Edition, kept SEPARATE from The Bathhouse
  judgeeyes: 'Judgment', // Judge Eyes — JP title of the same RGG game
  hiraganaforbiddenspeech: 'Learn Japanese RPG: Hiragana Forbidden Speech', // Hiragana Forbidden Speech — title prefix dropped
  '司書のお仕事魔導図書館を片付けろ': 'Librarian: Tidy Up the Arcane Library', // 司書のお仕事：魔導図書館を片付けろ！ — JP title
  momotarodentetsuworldchikyuwakiboudemawatteru: 'Momotaro Dentetsu World', // Momotaro Dentetsu World: Chikyu wa Kibou de Mawatteru! — full subtitle
  overwatch: 'Overwatch 2', // Overwatch — OW1 was shut down and replaced by OW2 in 2022
  pubg: 'PUBG: Battlegrounds', // PUBG — bare form of the same game (PUBG: Blindspot kept separate)
  playerunknownsbattlegrounds: 'PUBG: Battlegrounds', // PlayerUnknown's Battlegrounds — renamed 2021
  papermariorpg: 'Paper Mario: The Thousand-Year Door', // Paper Mario RPG — JP title ペーパーマリオRPG
  '8番のりは': 'Platform 8', // 8番のりば — JP title
  theplatform8: 'Platform 8', // The Platform 8 — stray article
  pogostuck: 'Pogostuck: Rage With Your Friends', // Pogostuck — subtitle dropped
  quarantinezone: 'Quarantine Zone: The Last Check', // Quarantine Zone — subtitle dropped
  refindself: 'Refind Self: The Personality Test Game', // Refind Self — subtitle dropped
  echoesofaincrad: 'Sword Art Online: Echoes of Aincrad', // Echoes of Aincrad — franchise prefix dropped
  theidolmastermillionlivetheaterdays: 'THE IDOLM@STER Million Live! Theater Days', // The Idolmaster Million Live! Theater Days — official @ styling
  theidolmastershinycolorssongforprism: 'THE IDOLM@STER Shiny Colors: Song for Prism', // The Idolmaster Shiny Colors: Song for Prism — official @ styling
  tamagotchinopetitpetitomisetchi: 'Tamagotchi no Puchi Puchi Omisetchi: Omachido-sama!', // Tamagotchi no Petit Petit Omisetchi — puchi/petit
  tamagotchinopuchipuchiomisecchiomachidosama: 'Tamagotchi no Puchi Puchi Omisetchi: Omachido-sama!', // Tamagotchi no Puchi Puchi Omisecchi: Omachido-sama! — tchi/cchi
  tamagotchinopuchipuchiomisetchi: 'Tamagotchi no Puchi Puchi Omisetchi: Omachido-sama!', // Tamagotchi no Puchi Puchi Omisetchi — subtitle dropped
  jigokusentothebathhouse: 'The Bathhouse', // Jigoku Sento: The Bathhouse — JP+EN doubled title
  jigokusentou: 'The Bathhouse', // Jigoku Sentou — romanized JP title of the EN release
  houseofashes: 'The Dark Pictures Anthology: House of Ashes', // House of Ashes — anthology prefix dropped
  thedarkpicturesanthologydevilinme: 'The Dark Pictures Anthology: The Devil in Me', // The Dark Pictures Anthology: Devil in Me — missing article
  gameoflifefornintendoswitch: 'The Game of Life for Nintendo Switch', // Game of Life for Nintendo Switch — missing article
  jinseigamefornintendoswitch: 'The Game of Life for Nintendo Switch', // Jinsei Game for Nintendo Switch — romanized JP 人生ゲーム
  sevendeadlysinsorigin: 'The Seven Deadly Sins: Origin', // Seven Deadly Sins: Origin — missing article
  rainbowsixsiege: 'Tom Clancy\'s Rainbow Six Siege', // Rainbow Six Siege — same game, publisher prefix dropped
  tomodachicollectionnewlife: 'Tomodachi Life', // Tomodachi Collection: New Life — JP title トモダチコレクション 新生活
  sheepraccoon: 'Ultimate Sheep Raccoon', // Sheep Raccoon — title prefix dropped
  unrailed2: 'Unrailed! 2: Back on Track', // Unrailed! 2 — official subtitle
  'wasdトリの冒険': 'WASD: The Adventure of Tori', // WASD トリの冒険 — JP title
  yakuza7likeadragon: 'Yakuza: Like a Dragon', // Yakuza 7: Like a Dragon — same game (RGG7)
  pawapuro20242025: 'eBaseball Powerful Pro Baseball 2024-2025', // Pawapuro 2024-2025 — romanized JP abbreviation
  gogh: 'gogh: Focus with Your Avatar', // gogh — subtitle dropped
};

/**
 * Spellings the alias key WOULD fold but that we deliberately leave alone,
 * because the fold is not provably safe. Matched against the NFKC-folded,
 * whitespace-tidied name, never the raw input — a stray trailing space or a
 * fullwidth character would otherwise walk straight past the exception and
 * get folded by the very alias it exists to block.
 */
const GAME_CANONICAL_DO_NOT_FOLD = new Set<string>([
  // "1.5+" plausibly abbreviates the "HD 1.5 + 2.5 ReMIX" collection (which is
  // its own value, 9 rows) rather than the 1.5 ReMIX this key folds to.
  'Kingdom Hearts HD 1.5+ ReMIX',
]);

/**
 * Lookup key for a game name: NFKC-folded, lowercased, diacritics stripped,
 * and every non-alphanumeric character removed. Deliberately lossy — it
 * exists to make "R.E.P.O.", "R.E.P.O" and "REPO" the same key.
 */
export function gameCanonicalKey(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** True when `name` is, as a whole, a game we know: a topic game or any spelling the alias table folds. */
export function isKnownGameName(name: string): boolean {
  return resolveTopicSlug(name) !== null || own(GAME_CANONICAL_ALIASES, gameCanonicalKey(name)) !== undefined;
}

/**
 * Fold an LLM-emitted game name to its agreed spelling. Returns null for
 * null/blank input so callers can persist it straight into a nullable column.
 * Unknown names come back with whitespace tidied and nothing else.
 */
export function normalizeGameCanonical(
  name: string | null | undefined,
): string | null {
  if (!name) return null;
  const cleaned = name.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  if (GAME_CANONICAL_DO_NOT_FOLD.has(cleaned)) return cleaned;
  return own(GAME_CANONICAL_ALIASES, gameCanonicalKey(cleaned)) ?? cleaned;
}
