/**
 * Seed the VSpo (Virtual eSports Project / ぶいすぽっ！) roster.
 *
 * For each member: resolve the YouTube channel → upsert `channel` + the
 * YouTube `channel_platform_link`. If a Twitch login is also provided,
 * resolve and add a second `channel_platform_link` for Twitch. Member
 * metadata (color, generation, legacy team, debut/birthday, X handle,
 * sub X handle, signature games, aliases) is written to the `channel`
 * row at the same time so the rest of the app can render badges, color
 * accents, and alias-aware autocomplete without per-page lookups.
 *
 * Idempotent: re-running the seed updates display name, avatar, banner,
 * description, and metadata from the latest source, without duplicating
 * channels or platform links.
 *
 * Roster verified 2026-04 against vspo.jp/member, ja.wikipedia.org, and
 * twitch.tv/team/vspo_official.
 */
import { db } from '../lib/db';
import { log } from '../lib/log';
import { channel, channelPlatformLink, eq, and, usablePlatformAvatarUrl, type Platform } from '@tsukimi/db';
import { youtubeAdapter, twitchAdapter, PlatformError } from '@tsukimi/platform';
import { assertRosterSeedStore, type RosterSeedStore } from '../lib/commands/roster-seed-store';

/** Marks a failed native database call. The per-member catch below turns any
 * other error into "this member failed, continue"; an uncertain database
 * outcome must instead stop the seed before another provider request. */
class SeedStoreFailure extends Error {
  constructor(readonly failure: unknown) {
    super('seed-vspo: native store failure');
  }
}
const storeCall = <T>(call: Promise<T>): Promise<T> =>
  call.catch((failure: unknown) => {
    throw new SeedStoreFailure(failure);
  });

interface VspoMember {
  /** URL slug for /channel/[slug]. Lowercase ASCII, hyphenated. */
  slug: string;
  /** Branch label, used as a country/region tag. */
  branch: 'JP' | 'EN';
  /** Canonical YouTube channel ID (UCxxxxxxxxxxxxxxxxxxxxxx) — preferred. */
  youtubeChannelId?: string;
  /** YouTube @handle without the @ — fallback when channel ID isn't known. */
  youtubeHandle?: string;
  /** Twitch login (lowercase user_login from helix). Optional. */
  twitchLogin?: string;
  /** Generation label as displayed in fan wikis. JP "Nki" or "EN W1/W2". */
  generation?: string;
  /** Legacy 0.2秒の物語-era sub-unit. Only ten members ever wore one. */
  legacyTeam?: 'LVG' | 'IBG' | 'CRG';
  /** Theme color from the official vspo.jp member card. CSS hex. */
  accentColor: string;
  /** Debut date as YYYY-MM-DD. */
  debutDate: string;
  /** Birthday as MM-DD. Year-agnostic — fans care about the date, not age. */
  birthday: string;
  /** X (Twitter) handle, no @ prefix. */
  xHandle?: string;
  /** Secondary/gaming X handle, when the member maintains one separate from their main. */
  subXHandle?: string;
  /** Fan-community emblem (1–2 emoji); declared by member in their YT/X bio. */
  fanmark?: string;
  /** Official member art to use when platform avatars are missing/default. */
  avatarUrl?: string;
  /** Top 2-3 games the member is associated with. */
  signatureGames?: string[];
  /** Lowercase aliases used by autocomplete: kanji name, kana name, romaji. */
  aliases?: string[];
}

// ─── JP roster (25) ──────────────────────────────────────────────────────────
// Generation labels follow the dominant fan-wiki convention (vspo.fandom,
// nushipedia). Some members joined off-cycle as transfers — those get
// `generation: 'transfer'` rather than a numbered wave.
const JP: VspoMember[] = [
  {
    slug: 'kaga-sumire', branch: 'JP', youtubeChannelId: 'UCyLGcqYs7RsBb3L0SJfzGYA', twitchLogin: 'kagasumire',
    generation: '1期', legacyTeam: 'LVG', accentColor: '#b0c4de',
    debutDate: '2018-10-20', birthday: '04-02', xHandle: 'sumire_kaga', subXHandle: 'Sumire_00', fanmark: '👾💤',
    signatureGames: ['Apex Legends', 'VALORANT', 'Rainbow Six Siege'],
    aliases: ['花芽すみれ', 'かがすみれ', 'sumire', 'すみれ'],
  },
  {
    slug: 'kaga-nazuna', branch: 'JP', youtubeChannelId: 'UCiMG6VdScBabPhJ1ZtaVmbw', twitchLogin: 'nazunakaga',
    generation: '1期', legacyTeam: 'LVG', accentColor: '#fabedc',
    debutDate: '2018-10-20', birthday: '04-02', xHandle: 'nazuna_kaga', subXHandle: 'nazupiii', fanmark: '🍣',
    signatureGames: ['Apex Legends', 'VALORANT'],
    aliases: ['花芽なずな', 'かがなずな', 'nazuna', 'なずな'],
  },
  {
    slug: 'kogara-toto', branch: 'JP', youtubeChannelId: 'UCgTzsBI0DIRopMylJEDqnog',
    generation: '2期', legacyTeam: 'LVG', accentColor: '#fff33f',
    debutDate: '2019-04-17', birthday: '10-10', xHandle: 'toto_kogara', subXHandle: 'kogara_sub', fanmark: '🔫🐥',
    signatureGames: ['PUBG', 'Apex Legends'],
    aliases: ['小雀とと', 'こがらとと', 'toto', 'とと'],
  },
  {
    slug: 'ichinose-uruha', branch: 'JP', youtubeChannelId: 'UC5LyYg6cCA4yHEYvtUsir3g', twitchLogin: 'uruhaichinose',
    generation: '2期', legacyTeam: 'LVG', accentColor: '#4182fa',
    debutDate: '2019-04-19', birthday: '12-23', xHandle: 'uruha_ichinose', subXHandle: 'uruhasub', fanmark: '🌠',
    signatureGames: ['Apex Legends', 'VALORANT'],
    aliases: ['一ノ瀬うるは', 'いちのせうるは', 'uruha', 'うるは'],
  },
  {
    slug: 'kurumi-noah', branch: 'JP', youtubeChannelId: 'UCIcAj6WkJ8vZ7DeJVgmeqKw', twitchLogin: '963noah',
    generation: '3期', legacyTeam: 'IBG', accentColor: '#ffdbfe',
    debutDate: '2020-03-14', birthday: '02-13', xHandle: 'n0ah_kurumi', subXHandle: '963Noah_sub', fanmark: '🧸♔',
    signatureGames: ['Apex Legends', 'VALORANT'],
    aliases: ['胡桃のあ', 'くるみのあ', 'noah', 'のあ'],
  },
  {
    slug: 'tosaki-mimi', branch: 'JP', youtubeChannelId: 'UCnvVG9RbOW3J6Ifqo-zKLiw',
    generation: '3期', legacyTeam: 'CRG', accentColor: '#c7b2d6',
    debutDate: '2020-07-04', birthday: '03-03', xHandle: 'mimi_tosaki', fanmark: '🐰🍭',
    signatureGames: ['Apex Legends', 'VALORANT'],
    aliases: ['兎咲ミミ', 'とさきみみ', 'mimi', 'みみ'],
  },
  {
    slug: 'asumi-sena', branch: 'JP', youtubeChannelId: 'UCF_U2GCKHvDz52jWdizppIA', twitchLogin: 'asumisena',
    generation: '3期', legacyTeam: 'CRG', accentColor: '#d2d2d2',
    debutDate: '2020-07-19', birthday: '01-18', xHandle: 'sena_asumi', subXHandle: 'Asumi__sub', fanmark: '🗝♠',
    signatureGames: ['Variety', 'Apex Legends'],
    aliases: ['空澄セナ', 'あすみせな', 'sena', 'せな'],
  },
  {
    slug: 'tachibana-hinano', branch: 'JP', youtubeChannelId: 'UCvUc0m317LWTTPZoBQV479A', twitchLogin: 'hinanotachiba7',
    generation: '3期', legacyTeam: 'IBG', accentColor: '#fa96c8',
    debutDate: '2020-08-14', birthday: '11-11', xHandle: 'hinano_tachiba7', subXHandle: 'hinano__otaku', fanmark: '🍫💘',
    signatureGames: ['Apex Legends', 'VALORANT', 'Rainbow Six Siege'],
    aliases: ['橘ひなの', 'たちばなひなの', 'hinano', 'ひなの'],
  },
  {
    slug: 'hanabusa-lisa', branch: 'JP', youtubeChannelId: 'UCurEA8YoqFwimJcAuSHU0MQ', twitchLogin: 'lisahanabusa',
    generation: '3期', legacyTeam: 'CRG', accentColor: '#d1de79',
    debutDate: '2020-08-15', birthday: '06-03', xHandle: 'Lisa_hanabusa', subXHandle: 'hanalisa_sub', fanmark: '💐',
    signatureGames: ['Apex Legends', 'Splatoon 3'],
    aliases: ['英リサ', 'はなぶさりさ', 'lisa', 'リサ'],
  },
  {
    slug: 'kisaragi-ren', branch: 'JP', youtubeChannelId: 'UCGWa1dMU_sDCaRQjdabsVgg', twitchLogin: 'ren_kisaragi__',
    generation: '3期', legacyTeam: 'IBG', accentColor: '#be2152',
    debutDate: '2020-10-18', birthday: '05-05', xHandle: 'ren_kisaragi__', subXHandle: 'sleeping_ren', fanmark: '⏰',
    signatureGames: ['Street Fighter 6', 'Apex Legends'],
    aliases: ['如月れん', 'きさらぎれん', 'ren', 'れん'],
  },
  {
    slug: 'kaminari-qpi', branch: 'JP', youtubeChannelId: 'UCMp55EbT_ZlqiMS3lCj01BQ', twitchLogin: 'kaminariqpi',
    generation: '4期', accentColor: '#ffd23c',
    debutDate: '2021-01-09', birthday: '05-18', xHandle: 'KaminariQpi', subXHandle: 'xprprQchanx', fanmark: '🌩',
    signatureGames: ['Apex Legends', 'VALORANT', 'Street Fighter 6'],
    aliases: ['神成きゅぴ', 'かみなりきゅぴ', 'qpi', 'きゅぴ'],
  },
  {
    slug: 'yakumo-beni', branch: 'JP', youtubeChannelId: 'UCjXBuHmWkieBApgBhDuJMMQ', twitchLogin: 'yakumobeni',
    generation: '4期', accentColor: '#85cab3',
    debutDate: '2021-04-16', birthday: '09-25', xHandle: 'beni_yakumo', subXHandle: '896_beni', fanmark: '💄💚',
    signatureGames: ['Apex Legends', 'VALORANT'],
    aliases: ['八雲べに', 'やくもべに', 'beni', 'べに'],
  },
  {
    slug: 'aizawa-ema', branch: 'JP', youtubeChannelId: 'UCPkKpOHxEDcwmUAnRpIu-Ng', twitchLogin: 'emtsmaru',
    generation: '4期', accentColor: '#b4f1f9',
    debutDate: '2021-09-18', birthday: '01-31', xHandle: 'Ema_Aizawa', subXHandle: 'subzawa_ovo', fanmark: '🥞💫',
    signatureGames: ['Apex Legends', 'VALORANT'],
    aliases: ['藍沢エマ', 'あいざわえま', 'ema', 'エマ'],
  },
  {
    slug: 'shinomiya-runa', branch: 'JP', youtubeChannelId: 'UCD5W21JqNMv_tV9nfjvF9sw', twitchLogin: 'shinomiya_runa',
    generation: '4期', accentColor: '#d6adff',
    debutDate: '2021-09-26', birthday: '02-22', xHandle: 'Runa_shinomiyA', subXHandle: 'SRuna_sub', fanmark: '☪️🐾',
    signatureGames: ['Apex Legends', 'Variety'],
    aliases: ['紫宮るな', 'しのみやるな', 'runa', 'るな'],
  },
  {
    slug: 'nekota-tsuna', branch: 'JP', youtubeChannelId: 'UCIjdfjcSaEgdjwbgjxC3ZWg', twitchLogin: 'tsuna_nekota',
    generation: '4期', accentColor: '#ff3652',
    debutDate: '2022-06-24', birthday: '11-27', xHandle: 'tsuna_nekota', subXHandle: 'neko_tatsuna', fanmark: '🍒✨',
    signatureGames: ['Apex Legends', 'VALORANT'],
    aliases: ['猫汰つな', 'ねこたつな', 'tsuna', 'つな'],
  },
  {
    slug: 'shiranami-ramune', branch: 'JP', youtubeChannelId: 'UC61OwuYOVuKkpKnid-43Twg', twitchLogin: 'ramuneshiranami',
    generation: '4期', accentColor: '#8eced9',
    debutDate: '2022-08-25', birthday: '03-21', xHandle: 'Ramune_Shirana3', subXHandle: 'withshiratama', fanmark: '🐻‍❄️🏖',
    signatureGames: ['Apex Legends', 'VALORANT'],
    aliases: ['白波らむね', 'しらなみらむね', 'ramune', 'らむね'],
  },
  {
    slug: 'komori-met', branch: 'JP', youtubeHandle: 'Met_Komori', twitchLogin: 'met_komori',
    generation: 'transfer', accentColor: '#fba03f',
    debutDate: '2023-02-01', birthday: '12-10', xHandle: 'Met_Komori', subXHandle: 'No1NEEEEET', fanmark: '🪐',
    signatureGames: ['Street Fighter 6', 'Apex Legends'],
    aliases: ['小森めと', 'こもりめと', 'met', 'めと'],
  },
  {
    slug: 'yumeno-akari', branch: 'JP', youtubeHandle: 'akarindao', twitchLogin: 'akarindao',
    generation: 'transfer', accentColor: '#ff8684',
    debutDate: '2023-06-21', birthday: '05-05', xHandle: 'AKARINdaooo', fanmark: '🍼',
    signatureGames: ['Variety', 'FPS'],
    aliases: ['夢野あかり', 'ゆめのあかり', 'akari', 'あかり'],
  },
  {
    slug: 'yano-kuromu', branch: 'JP', youtubeHandle: 'YanoKuromu', twitchLogin: 'kuromuyano',
    generation: '5期', accentColor: '#909ec8',
    debutDate: '2023-11-24', birthday: '06-16', xHandle: 'kuromu_yano', subXHandle: 'kuromu_yano_sub', fanmark: '💀⛓️',
    signatureGames: ['Apex Legends', 'VALORANT'],
    aliases: ['夜乃くろむ', 'やのくろむ', 'kuromu', 'くろむ'],
  },
  {
    slug: 'tsumugi-kokage', branch: 'JP', youtubeHandle: 'Kokage_Tsumugi', twitchLogin: 'kokage_tsumugi',
    generation: '5期', accentColor: '#5195e1',
    debutDate: '2024-03-19', birthday: '10-26', xHandle: 'kokage_tsumugi', subXHandle: 'tumuohakusai', fanmark: '📘💧',
    signatureGames: ['VALORANT', 'Street Fighter 6'],
    aliases: ['紡木こかげ', 'つむぎこかげ', 'kokage', 'こかげ', 'つむ'],
  },
  {
    slug: 'sendo-yuuhi', branch: 'JP', youtubeHandle: 'SendoYuuhi', twitchLogin: 'sendo_yuuhi',
    generation: '5期', accentColor: '#ed784a',
    debutDate: '2024-05-02', birthday: '12-03', xHandle: 'yuuhi_sendo', subXHandle: '1010U1_', fanmark: '🫠',
    signatureGames: ['League of Legends', 'Teamfight Tactics', 'Street Fighter 6'],
    aliases: ['千燈ゆうひ', 'せんどうゆうひ', 'yuuhi', 'ゆうひ'],
  },
  {
    slug: 'choya-hanabi', branch: 'JP', youtubeHandle: 'HanabiChoya', twitchLogin: 'choyahanabi',
    generation: '6期', accentColor: '#ea5506',
    debutDate: '2024-11-02', birthday: '04-09', xHandle: 'Hanabi_Choya', subXHandle: 'Hanabi_C_sub', fanmark: '🦋🎆',
    signatureGames: ['Street Fighter 6', 'VALORANT', 'Apex Legends'],
    aliases: ['蝶屋はなび', 'ちょうやはなび', 'hanabi', 'はなび'],
  },
  {
    slug: 'amayui-moka', branch: 'JP', youtubeHandle: 'Moka_Amayui', twitchLogin: 'amayui_moka',
    generation: '6期', accentColor: '#eca0aa',
    debutDate: '2024-11-02', birthday: '02-26', xHandle: 'Amayui_Moka', subXHandle: 'hachimitsuWaro', fanmark: '🕹️🔖',
    avatarUrl: 'https://vspo.jp/wp-content/uploads/2024/11/sd-moka.webp',
    signatureGames: ['Street Fighter 6', 'VALORANT', 'Apex Legends'],
    aliases: ['甘結もか', 'あまゆいもか', 'moka', 'もか'],
  },
  {
    slug: 'ginjo-saine', branch: 'JP', youtubeHandle: 'Saine_Ginjo', twitchLogin: 'saineginjo',
    generation: '7期', accentColor: '#58535e',
    debutDate: '2026-01-14', birthday: '09-12', xHandle: 'saine_ginjo', fanmark: '🎈',
    signatureGames: ['League of Legends', 'VALORANT', 'Apex Legends'],
    aliases: ['銀城サイネ', 'ぎんじょうさいね', 'saine', 'サイネ'],
  },
  {
    slug: 'tatsumaki-chise', branch: 'JP', youtubeHandle: 'Chise_Tatsumaki',
    generation: '7期', accentColor: '#beff77',
    debutDate: '2026-01-14', birthday: '07-30', xHandle: 'chise_tatsumaki', fanmark: '🐉🌪️',
    signatureGames: ['League of Legends', 'Eternal Return', 'Variety'],
    aliases: ['龍巻ちせ', 'たつまきちせ', 'chise', 'ちせ'],
  },
];

// ─── EN roster (7) ───────────────────────────────────────────────────────────
const EN: VspoMember[] = [
  {
    slug: 'remia-aotsuki', branch: 'EN', youtubeHandle: 'RemiaAotsuki', twitchLogin: 'remiaaotsuki',
    generation: 'EN1', accentColor: '#398fb2',
    debutDate: '2024-06-30', birthday: '02-03', xHandle: 'RemiaAotsuki', fanmark: '🔋🔭',
    signatureGames: ['VALORANT', 'Counter-Strike 2', 'Apex Legends'],
    aliases: ['青月レミア', 'あおつきれみあ', 'remia'],
  },
  {
    slug: 'arya-kuroha', branch: 'EN', youtubeHandle: 'aryakuroha', twitchLogin: 'aryakuroha',
    generation: 'EN1', accentColor: '#212121',
    debutDate: '2024-06-30', birthday: '09-22', xHandle: 'aryakuroha', fanmark: '♦️🔪',
    signatureGames: ['Apex Legends', 'VALORANT', 'Minecraft'],
    aliases: ['黒刃アリヤ', 'くろはありや', 'arya'],
  },
  {
    slug: 'jira-jisaki', branch: 'EN', youtubeHandle: 'jirajisaki', twitchLogin: 'jirajisaki',
    generation: 'EN1', accentColor: '#606d3d',
    debutDate: '2024-06-30', birthday: '11-04', xHandle: 'jirajisaki', fanmark: '⛰️',
    signatureGames: ['Apex Legends', 'Pokemon', 'Counter-Strike 2'],
    aliases: ['地崎ジラ', 'じさきじら', 'jira'],
  },
  {
    slug: 'narin-mikure', branch: 'EN', youtubeHandle: 'narinmikure', twitchLogin: 'narinmikure',
    generation: 'EN2', accentColor: '#f3a6ef',
    debutDate: '2024-08-25', birthday: '12-09', xHandle: 'narinmikure', fanmark: '🌃🌷',
    signatureGames: ['VALORANT', 'Apex Legends'],
    aliases: ['美暮ナリン', 'みくれなりん', 'narin'],
  },
  {
    slug: 'riko-solari', branch: 'EN', youtubeHandle: 'rikosolari', twitchLogin: 'rikosolari',
    generation: 'EN2', accentColor: '#9373d7',
    debutDate: '2024-08-25', birthday: '03-24', xHandle: 'rikosolari', fanmark: '👩‍🚀💜',
    signatureGames: ['Apex Legends', 'Minecraft'],
    aliases: ['ソラリリコ', 'そらりりこ', 'riko'],
  },
  {
    slug: 'eris-suzukami', branch: 'EN', youtubeHandle: 'ErisSuzukami', twitchLogin: 'erissuzukami',
    generation: 'EN3', accentColor: '#90b2f8',
    debutDate: '2025-11-16', birthday: '07-12', xHandle: 'ErisSuzukami', fanmark: '🎣☁️',
    signatureGames: ['VALORANT', 'Apex Legends', 'League of Legends'],
    aliases: ['涼上エリス', 'すずかみえりす', 'eris'],
  },
  {
    slug: 'juno-umezono', branch: 'EN', youtubeHandle: 'JunoUmezono', twitchLogin: 'junoumezono',
    generation: 'EN4', accentColor: '#923173',
    debutDate: '2026-03-29', birthday: '08-10', xHandle: 'JunoUmezono', fanmark: '😈🍬',
    signatureGames: ['VALORANT', 'Apex Legends'],
    aliases: ['梅園ジュノ', 'うめぞのじゅの', 'juno'],
  },
];

const ROSTER = [...JP, ...EN];

/**
 * `store` selects the native (D1) path and is supplied only by the native
 * worker runtime; without it the PostgreSQL statements run exactly as before.
 * Provider calls, their order and the log lines are the same on both paths.
 * Natively each member's channel + YouTube link is one atomic batch and the
 * Twitch link is a second one.
 */
export async function runSeedVspo(_opts: { signal: AbortSignal; store?: RosterSeedStore }) {
  const store = _opts.store;
  if (store) assertRosterSeedStore(store);
  const dbi = store ? undefined : db();
  let channelsAdded = 0;
  let channelsUpdated = 0;
  let twitchLinksAdded = 0;
  let failed = 0;

  for (const member of ROSTER) {
    try {
      // 1) Resolve YouTube to get display name + avatar + description.
      const ytQuery = member.youtubeChannelId ?? `@${member.youtubeHandle ?? ''}`;
      const yt = await youtubeAdapter.resolveChannel(ytQuery);
      const resolvedAvatarUrl = member.avatarUrl ?? usablePlatformAvatarUrl(yt.avatarUrl);

      const memberFields = {
        accentColor: member.accentColor,
        generation: member.generation ?? null,
        legacyTeam: member.legacyTeam ?? null,
        debutDate: member.debutDate,
        birthday: member.birthday,
        xHandle: member.xHandle ?? null,
        subXHandle: member.subXHandle ?? null,
        fanmark: member.fanmark ?? null,
        signatureGames: member.signatureGames ?? null,
        aliases: member.aliases ? member.aliases.map((a) => a.toLowerCase()) : null,
      };

      let channelId: string;
      const mediaRefreshedAt = resolvedAvatarUrl || yt.bannerUrl ? new Date() : null;
      if (store) {
        // 2+3) Native: channel upsert and YouTube link in one atomic batch.
        const written = await storeCall(
          store.upsertMember(
            {
              slug: member.slug,
              displayName: yt.displayName,
              description: yt.description,
              country: member.branch === 'EN' ? 'EN' : 'JP',
              avatarUrl: resolvedAvatarUrl,
              bannerUrl: yt.bannerUrl,
              mediaRefreshedAt,
              ...memberFields,
              updatedAt: new Date(),
            },
            { platform: 'youtube', platformChannelId: yt.platformChannelId, handle: yt.handle },
          ),
        );
        channelId = written.channelId;
        if (written.created) channelsAdded += 1;
        else channelsUpdated += 1;
      } else {
        // 2) Upsert the canonical channel row.
        const existing = await dbi!
          .select({ id: channel.id })
          .from(channel)
          .where(eq(channel.slug, member.slug))
          .limit(1);
        if (existing[0]) {
          channelId = existing[0].id;
          await dbi!
            .update(channel)
            .set({
              displayName: yt.displayName,
              description: yt.description,
              ...(resolvedAvatarUrl ? { avatarUrl: resolvedAvatarUrl } : {}),
              bannerUrl: yt.bannerUrl,
              ...(mediaRefreshedAt ? { mediaRefreshedAt } : {}),
              country: member.branch === 'EN' ? 'EN' : 'JP',
              primaryPlatform: 'youtube',
              reviewStatus: 'approved',
              isActive: true,
              ...memberFields,
              updatedAt: new Date(),
            })
            .where(eq(channel.id, channelId));
          channelsUpdated += 1;
        } else {
          const inserted = await dbi!
            .insert(channel)
            .values({
              slug: member.slug,
              displayName: yt.displayName,
              description: yt.description,
              country: member.branch === 'EN' ? 'EN' : 'JP',
              primaryPlatform: 'youtube',
              avatarUrl: resolvedAvatarUrl,
              bannerUrl: yt.bannerUrl,
              ...(mediaRefreshedAt ? { mediaRefreshedAt } : {}),
              reviewStatus: 'approved',
              ...memberFields,
            })
            .returning({ id: channel.id });
          channelId = inserted[0]!.id;
          channelsAdded += 1;
        }

        // 3) Upsert the YouTube platform link.
        await upsertPlatformLink(channelId, 'youtube', yt.platformChannelId, yt.handle);
      }

      // 4) If a Twitch login is configured, resolve and add it too.
      if (member.twitchLogin) {
        try {
          const tw = await twitchAdapter.resolveChannel(member.twitchLogin);
          const added = store
            ? await storeCall(store.upsertLink(channelId, { platform: 'twitch', platformChannelId: tw.platformChannelId, handle: tw.handle }))
            : await upsertPlatformLink(channelId, 'twitch', tw.platformChannelId, tw.handle);
          if (added) twitchLinksAdded += 1;
        } catch (twErr) {
          if (twErr instanceof SeedStoreFailure) throw twErr;
          if (twErr instanceof PlatformError && twErr.code === 'not_found') {
            log.warn('seed-vspo: twitch login not found', { slug: member.slug, login: member.twitchLogin });
          } else {
            log.warn('seed-vspo: twitch resolve failed', { slug: member.slug, error: String(twErr) });
          }
        }
      }
    } catch (err) {
      if (err instanceof SeedStoreFailure) throw err.failure;
      failed += 1;
      if (err instanceof PlatformError && err.code === 'not_found') {
        log.warn('seed-vspo: youtube not found', { slug: member.slug });
      } else {
        log.error('seed-vspo: failed', err, { slug: member.slug });
      }
    }
  }

  log.info('seed-vspo: complete', {
    total: ROSTER.length,
    channelsAdded,
    channelsUpdated,
    twitchLinksAdded,
    failed,
  });
}

async function upsertPlatformLink(
  channelId: string,
  platform: Platform,
  platformChannelId: string,
  handle: string | null,
): Promise<boolean> {
  const dbi = db();
  const existing = await dbi
    .select({ id: channelPlatformLink.id })
    .from(channelPlatformLink)
    .where(
      and(
        eq(channelPlatformLink.platform, platform),
        eq(channelPlatformLink.platformChannelId, platformChannelId),
      ),
    )
    .limit(1);
  if (existing[0]) {
    if (handle) {
      await dbi
        .update(channelPlatformLink)
        .set({ platformHandle: handle })
        .where(eq(channelPlatformLink.id, existing[0].id));
    }
    return false;
  }
  await dbi.insert(channelPlatformLink).values({
    channelId,
    platform,
    platformChannelId,
    platformHandle: handle,
  });
  return true;
}
