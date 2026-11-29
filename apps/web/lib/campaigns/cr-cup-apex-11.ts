/**
 * CR Cup Apex #11 (Crazy Raccoon Cup Apex Legends, 2026-10-04) — the data
 * behind the temporary event page at /events/cr-cup-apex-11.
 *
 * Roster and schedule are static. The optional prediction poll uses private
 * tables installed by migration 0106; live member state uses existing tables.
 * The campaign turns itself off on `closesAt` without a deploy (see ./phase.ts).
 * Retired early on 2026-10-08 at the owner's request: the page, its state API
 * and the poll are hidden from the release that shipped /events onward. The
 * route, this directory and their tests are kept as the template for the next
 * event; docs/campaigns/README.md lists what a new event has to change.
 *
 * Roster: Crazy Raccoon's lineup announced 2026-09-29, as republished by
 * five independent outlets that agree on all 20 teams (no team names or
 * coaches were announced). Channels come from each player's FollowBoard
 * profile; every Twitch login was checked to exist and YouTube handles were
 * resolved to channel ids. VSPO members use the roster seed's channels
 * (apps/worker/src/cli/seed-vspo.ts) — the test keeps the two in step.
 * `pov` is where the player has recently streamed Apex; the viewer can still
 * switch a tile to the other platform when the player has one.
 *
 * X: the account each player links from their own Twitch or YouTube channel
 * (VSPO members: the roster seed's `xHandle`), each checked by display name
 * and bio. `xIcon` is that profile's image as of 2026-09-30. X serves no
 * "current icon" URL, so a player who changes their icon falls back to the
 * roster avatar or an initial until the row is refreshed.
 *
 * Format: Crazy Raccoon's two FORMAT (大会形式) slides.
 */

export type PovPlatform = 'twitch' | 'youtube';

/** Label for a player with no agency to name. Translated in the UI. */
export type PlayerRole = 'streamer' | 'creator' | 'independent';

export interface CampaignPlayer {
  team: number;
  name: string;
  /** Agency or team, shown verbatim (proper nouns are not translated). */
  org?: string;
  role?: PlayerRole;
  /** Roster channel slug when the player is a VSPO member. */
  vspoSlug?: string;
  /** Lower-case Twitch login. */
  twitch?: string;
  /** `UC…` channel id for links and verified live discovery, not a handle. */
  youtubeChannelId?: string;
  /** X handle, no @, cased as the profile shows it. */
  x: string;
  /** The profile image behind that handle: `<image id>/<token>.<ext>` on pbs.twimg.com. */
  xIcon: string;
  pov: PovPlatform;
}

export interface CampaignTeam {
  number: number;
  players: readonly [CampaignPlayer, CampaignPlayer, CampaignPlayer];
}

function p(team: number, player: Omit<CampaignPlayer, 'team'>): CampaignPlayer {
  return { team, ...player };
}

function team(number: number, players: CampaignTeam['players']): CampaignTeam {
  return { number, players };
}

export const CR_CUP_APEX_11 = {
  slug: 'cr-cup-apex-11',
  path: '/events/cr-cup-apex-11',
  watchPath: '/events/cr-cup-apex-11/watch',
  // All instants are UTC; the comments give the JST wall clock the event
  // was announced in.
  /** The official announcement (19:00 JST, Sep 29). The page exists from here. */
  announcedAt: '2026-09-29T10:00:00Z',
  /** Oct 1 00:00 JST — three scrim days, times not published. */
  scrimsStartAt: '2026-09-30T15:00:00Z',
  /** Oct 4 00:00 JST — the final day. */
  finalDayStartAt: '2026-10-03T15:00:00Z',
  /** Oct 4 17:00 JST — main event start. */
  mainEventAt: '2026-10-04T08:00:00Z',
  /** Oct 5 00:00 JST — results and VODs. */
  resultsFromAt: '2026-10-04T15:00:00Z',
  /**
   * Oct 9 00:00 JST — retired (owner, 2026-10-08) before the planned Oct 12
   * close; no deploy can land before this instant, so the page is gone on ship.
   */
  closesAt: '2026-10-08T15:00:00Z',
  /**
   * Which archived broadcast is a member's main-event POV (results week):
   * one that started within three hours before to one hour after the start
   * and whose title names the cup. A reflection stream later that night, or
   * any other stream in the window, is not the event. Postgres ARE and JS
   * regex alike; matched case-insensitively. A member whose title does not
   * name the cup simply gets no archive tile (their channel plays instead).
   */
  archiveTitlePattern: 'CR\\s?(カップ|CUP)|Crazy\\s?Raccoon\\s?Cup|くらかぷ',
  archiveWindow: { from: '2026-10-04T05:00:00Z', to: '2026-10-04T09:00:00Z' },
  /**
   * When the worker looks for the non-VSPO YouTube POVs on its own (Oct 2):
   * scrim day 3 starts 21:00 JST (owner), the final 17:00 JST (mainEventAt);
   * each window is start −40 min … +5 min. The same instants are the rows of
   * migration 0118 (`external_live_cup_schedule`; a parity test keeps them
   * equal), and the POV view reads its feeds every minute instead of every
   * two from a window's start until three hours after it closes.
   */
  discoveryWindows: [
    { opensAt: '2026-10-03T11:20:00Z', closesAt: '2026-10-03T12:05:00Z' },
    { opensAt: '2026-10-04T07:20:00Z', closesAt: '2026-10-04T08:05:00Z' },
  ],
  format: {
    /** Match point: a team at or past this total wins the cup with its next Champion. */
    matchPoint: 50,
    placement: [
      { from: 1, to: 1, points: 12 },
      { from: 2, to: 2, points: 9 },
      { from: 3, to: 3, points: 7 },
      { from: 4, to: 4, points: 5 },
      { from: 5, to: 5, points: 4 },
      { from: 6, to: 7, points: 3 },
      { from: 8, to: 10, points: 2 },
      { from: 11, to: 15, points: 1 },
      { from: 16, to: 20, points: 0 },
    ],
    killPoints: 1,
    /** Kill points count up to `points` per match through `untilMatch`; uncapped after. */
    killCap: { untilMatch: 3, points: 6 },
    /** World's Edge, then Olympus, swapping every this many matches. */
    mapRotationEvery: 2,
    /** The second tiebreak compares this many matches. */
    tiebreakMatches: 5,
  },
  caster: '平岩康佑',
  analyst: 'Alelu',
  officialSite: 'https://crcup.jp/',
  officialX: 'https://x.com/crazyraccoon406',
  /**
   * Crazy Raccoon's own channels. The broadcast platform was not announced,
   * so the broadcast tile opens on YouTube (the channel that carried past
   * cups) and offers Twitch as the alternative.
   */
  broadcast: {
    youtubeChannelId: 'UCV3h-YCXiKiMmVupdknm73Q',
    twitch: 'crazyraccoon406',
    pov: 'youtube' as PovPlatform,
    /**
     * The main-event YouTube video once Crazy Raccoon publishes it (its
     * scheduled stream / waiting room). Channel-form embeds can say "This
     * video is unavailable" even while the channel is live (2026-10-01,
     * Deppy); the exact video plays. Null until known: the channel embed is
     * the fallback.
     */
    videoId: null as string | null,
    /**
     * Only the main event is broadcast officially (Oct 4 17:00 JST; the
     * scrims are not), so the POV view shows this tile by default only from
     * 16:15 JST, ahead of any pre-show, through the end of that day. The
     * viewer can still show or hide it at any time.
     */
    onAirFrom: '2026-10-04T07:15:00Z',
    onAirUntil: '2026-10-04T15:00:00Z',
  },
  teams: [
  team(1, [
    p(1, { name: 'LEO', org: 'Hey! Say! JUMP', youtubeChannelId: 'UCLmqOGpWDsqqoXcww4-Y7dQ', x: 'room_leo_info', xIcon: '1438087702952300549/ynxu6NF4.jpg', pov: 'youtube' }),
    p(1, { name: 'ヒカキン', role: 'creator', twitch: 'hikakin', youtubeChannelId: 'UCX1xppLvuj03ubLio8jslyA', x: 'hikakin', xIcon: '2006602716844535810/zaKv0MUS.jpg', pov: 'youtube' }),
    p(1, { name: 'cheeky', org: 'SBI e-Sports', twitch: 'tttcheekyttt', youtubeChannelId: 'UCQOsS5I8mof9H33QH4j49nA', x: 'tttcheekyttt', xIcon: '1933453741447131139/XWQYK_8O.jpg', pov: 'youtube' }),
  ]),
  team(2, [
    p(2, { name: 'Ras', org: 'Crazy Raccoon', twitch: 'ras_sama', youtubeChannelId: 'UCkiCNZ6c5Th3NpL2U8IhUWw', x: 'Ras9915', xIcon: '1505220889839030272/YnaOqr4M.jpg', pov: 'youtube' }),
    p(2, { name: 'SHAKA', org: 'ZETA DIVISION', twitch: 'fps_shaka', youtubeChannelId: 'UCjg5-lUiUzdmzzBRY9Xqrhw', x: 'avashaka', xIcon: '1871100394421796864/bEE1YV-7.jpg', pov: 'twitch' }),
    p(2, { name: '葛葉', org: 'にじさんじ', youtubeChannelId: 'UCSFCh5NL4qXrAy9u-u2lX3g', x: 'Vamp_Kuzu', xIcon: '1135233496463491072/j61CdEPG.png', pov: 'youtube' }),
  ]),
  team(3, [
    p(3, { name: '天月', org: 'Crazy Raccoon', twitch: 'cr_amatsuki', youtubeChannelId: 'UCY_10f4ef0e1T2skAbHBQTg', x: '_amatsuki_', xIcon: '1609859661922197504/3LpeQ8iW.jpg', pov: 'twitch' }),
    p(3, { name: '関優太', role: 'streamer', twitch: 'stylishnoob4', youtubeChannelId: 'UC2j4lymo8Ce_1RXMeo4afcQ', x: 'stylishnoob', xIcon: '2098111412950433792/XAiVNyJ_.jpg', pov: 'twitch' }),
    p(3, { name: 'ハセシン', org: 'Rush Gaming', youtubeChannelId: 'UCSF2vv7HFeQHrv1DinGLBLw', x: 'HASESHIN_Rush', xIcon: '1630817007406034945/Pg4AoycU.jpg', pov: 'youtube' }),
  ]),
  team(4, [
    p(4, { name: 'ありさか', org: 'Crazy Raccoon', twitch: 'cr_arisakaaa', youtubeChannelId: 'UCLLuaTElO1eRGOo2qc_Rdsw', x: 'ArisakaaaT', xIcon: '1761194810155868160/9DFAwCdX.jpg', pov: 'twitch' }),
    p(4, { name: '一ノ瀬うるは', vspoSlug: 'ichinose-uruha', org: 'ぶいすぽっ！', twitch: 'uruhaichinose', youtubeChannelId: 'UC5LyYg6cCA4yHEYvtUsir3g', x: 'uruha_ichinose', xIcon: '1753117533664940032/NP-aP5RZ.jpg', pov: 'youtube' }),
    p(4, { name: 'えでん', role: 'streamer', twitch: 'x_eden07', youtubeChannelId: 'UCwE9aEtbOxKafl8FXolgd8g', x: 'xEden07', xIcon: '1683355246352031744/iyEB_xb7.jpg', pov: 'youtube' }),
  ]),
  team(5, [
    p(5, { name: 'ローレン・イロアス', org: 'にじさんじ', twitch: 'lauren_iroas2434', youtubeChannelId: 'UCgmFrRcyH7d1zR9sIVQhFow', x: 'Lauren_iroas', xIcon: '1416860122400260098/XQ6OGZhK.jpg', pov: 'youtube' }),
    p(5, { name: 'じゃすぱー', org: 'Crazy Raccoon', twitch: 'jasper7se', youtubeChannelId: 'UCzAMU5Kgj8fGxVtcwTcq-_g', x: 'Jasper7se', xIcon: '1650753148838100992/ujzSuTZR.jpg', pov: 'twitch' }),
    p(5, { name: 'Cpt', org: 'Crazy Raccoon', twitch: 'cr_cpt', youtubeChannelId: 'UCB3Sj1L1PacFLSdFwct7faA', x: 'ApexerCpt', xIcon: '2099000938426179584/ZmGDAJQC.jpg', pov: 'youtube' }),
  ]),
  team(6, [
    p(6, { name: '加藤純一', role: 'streamer', twitch: 'kato_junichi0817', youtubeChannelId: 'UCx1nAvtVDIsaGmCMSe8ofsQ', x: 'unkochan1234567', xIcon: '1567883469682012160/REhbDoot.jpg', pov: 'twitch' }),
    p(6, { name: 'すもも', org: 'DetonatioN', twitch: 'sumomo_x', youtubeChannelId: 'UC38hCsF3st1pBJBw8JnAu2g', x: 'SUMOMOXqX', xIcon: '1700077459222466560/O8WS0euf.jpg', pov: 'twitch' }),
    p(6, { name: 'たいじ', org: 'REJECT', twitch: 'yaritaiji', youtubeChannelId: 'UCTrckUWmmrRZcNrfu1mZDOg', x: 'taijich0324', xIcon: '1042311297155526656/x9w0plZ1.jpg', pov: 'twitch' }),
  ]),
  team(7, [
    p(7, { name: '柊ツルギ', org: 'ネオポルテ', twitch: 'hiiragitsurugi', youtubeChannelId: 'UCWnQDjlXTLDyYowc3LaHyJQ', x: 'HiiragiTsurugi', xIcon: '1807695475996491776/1g_2B3gT.jpg', pov: 'twitch' }),
    p(7, { name: 'まろん', twitch: 'maronnv', org: 'RIDDLE ORDER', youtubeChannelId: 'UCVU9FJUDdsjIFbJijf9kxrg', x: 'ridmaron', xIcon: '2033495159607058433/XSGC6CVr.jpg', pov: 'twitch' }),
    p(7, { name: 'SPYGEA', role: 'streamer', twitch: 'spygea', youtubeChannelId: 'UCBnFEiB9v4afsg8tbhmIACQ', x: 'spygea_jp', xIcon: '2048684243879165953/HAHUG3LW.jpg', pov: 'twitch' }),
  ]),
  team(8, [
    p(8, { name: 'ボドカ', org: 'RIDDLE ORDER', twitch: 'vodkavdk', youtubeChannelId: 'UCIYaPLvP0y2LbSYk7QbRSmQ', x: 'VodkaChaso', xIcon: '1314690370362433536/mKX1VstZ.jpg', pov: 'twitch' }),
    p(8, { name: '猫汰つな', vspoSlug: 'nekota-tsuna', org: 'ぶいすぽっ！', twitch: 'tsuna_nekota', youtubeChannelId: 'UCIjdfjcSaEgdjwbgjxC3ZWg', x: 'tsuna_nekota', xIcon: '2023324794620624896/c93bsg_M.jpg', pov: 'youtube' }),
    p(8, { name: '麻倉シノ', org: 'ネオポルテ', twitch: 'asakura_shino', youtubeChannelId: 'UCTxoJgb4DzMd7tiM8cvf4PA', x: 'Shino_Asakura5', xIcon: '2021168418720972802/fLgbZxy4.jpg', pov: 'youtube' }),
  ]),
  team(9, [
    p(9, { name: 'kinako', org: 'Crazy Raccoon', twitch: 'kinapoppo', youtubeChannelId: 'UCrWkFUu3DK5XpYBUPDC5uLA', x: 'kinako_pop', xIcon: '1443896900206301186/QlZD_qXn.jpg', pov: 'youtube' }),
    p(9, { name: '橘ひなの', vspoSlug: 'tachibana-hinano', org: 'ぶいすぽっ！', twitch: 'hinanotachiba7', youtubeChannelId: 'UCvUc0m317LWTTPZoBQV479A', x: 'hinano_tachiba7', xIcon: '1941584710591000576/-QPqvSMd.jpg', pov: 'youtube' }),
    p(9, { name: 'りんしゃんつかい', role: 'streamer', twitch: 'rinshannn', youtubeChannelId: 'UCwi6eIUXQWODveI1EsUn0MA', x: 'Rinshannnn', xIcon: '1583433862142566400/xIl24Xi2.jpg', pov: 'youtube' }),
  ]),
  team(10, [
    p(10, { name: 'AlphaAzur', role: 'streamer', twitch: 'alphaazur', youtubeChannelId: 'UCdlxcNp-rmCrIfZwORXr0Og', x: 'AzurAlpha', xIcon: '1583344381070741504/G6TtzNA3.jpg', pov: 'youtube' }),
    p(10, { name: '叢雲カゲツ', org: 'にじさんじ', twitch: 'kagetsu_2434', youtubeChannelId: 'UChdY64fJb14Nfnbs8EGdQig', x: 'Kagetsu_2434', xIcon: '1690628824508334080/UFuZUaxr.jpg', pov: 'youtube' }),
    p(10, { name: 'イブラヒム', org: 'にじさんじ', twitch: 'ibrahimtv_2434', youtubeChannelId: 'UCmZ1Rbthn-6Jm_qOGjYsh5A', x: 'honmono_ibrahim', xIcon: '1221692992613842945/Sjax9T-b.jpg', pov: 'youtube' }),
  ]),
  team(11, [
    p(11, { name: '常闇トワ', org: 'ホロライブ', twitch: 'tokoyamitowa_holo', youtubeChannelId: 'UC1uv2Oq6kNxgATlCiez59hw', x: 'tokoyamitowa', xIcon: '2077749951136985088/tupElBCk.jpg', pov: 'twitch' }),
    p(11, { name: 'うるか', org: 'Crazy Raccoon', twitch: 'ow_uruca', youtubeChannelId: 'UChrTMfNcD1eN2ENGWBD7lUQ', x: 'ow_uruca', xIcon: '2046187824664522752/fwFQDArb.jpg', pov: 'youtube' }),
    p(11, { name: 'ゆふな', org: 'JOZ', twitch: 'yufuna', youtubeChannelId: 'UCjSeZKF4cMVCsuI9Yk92txg', x: '_YFNA', xIcon: '1490306723462397957/eKxXHP1g.jpg', pov: 'twitch' }),
  ]),
  team(12, [
    p(12, { name: 'Kamito', role: 'independent', twitch: 'kamito_jp', youtubeChannelId: 'UCgYCMluaLpERsyNXlPOvBtA', x: 'kamito_otaku', xIcon: '1774778123940442113/RqJIWio5.jpg', pov: 'youtube' }),
    p(12, { name: '八雲べに', vspoSlug: 'yakumo-beni', org: 'ぶいすぽっ！', twitch: 'yakumobeni', youtubeChannelId: 'UCjXBuHmWkieBApgBhDuJMMQ', x: 'beni_yakumo', xIcon: '2103153841147650048/y5V2J2rc.jpg', pov: 'youtube' }),
    p(12, { name: '渋谷ハル', org: 'ネオポルテ', twitch: 'shibuyahal', youtubeChannelId: 'UChLfthKoUV502J7gU9STArg', x: 'ShibuyaHAL', xIcon: '1876596978723049472/FTZgqf3l.jpg', pov: 'youtube' }),
  ]),
  team(13, [
    p(13, { name: 'わいわい', org: 'Crazy Raccoon', twitch: 'crazyraccoonyy', youtubeChannelId: 'UCSkLRGGIGKOtinamhcy_42g', x: 'ABCDYY', xIcon: '1865476004179021824/5W43eJ9a.jpg', pov: 'twitch' }),
    p(13, { name: 'NIRU', role: 'streamer', twitch: 'nniru', youtubeChannelId: 'UC3UvC3byXL0o-daNS54m1Xg', x: 'nirunno', xIcon: '2075831005873856512/35vKHcqC.jpg', pov: 'twitch' }),
    p(13, { name: 'neth', org: 'Crazy Raccoon', twitch: 'neth3', youtubeChannelId: 'UC4YCmLG9c7V-nCvcak49Meg', x: 'neth_vz', xIcon: '2099363724788486144/tXx1B0cl.jpg', pov: 'twitch' }),
  ]),
  team(14, [
    p(14, { name: 'k4sen', role: 'streamer', twitch: 'k4sen', youtubeChannelId: 'UChUjERVG8eKEAJSCef-tTmg', x: 'k4sen', xIcon: '2067175499613470721/yYC1XybD.jpg', pov: 'twitch' }),
    p(14, { name: 'ゆきお', org: 'RIDDLE ORDER', twitch: 'yukiofps14', youtubeChannelId: 'UCn85IB3kxNMo993oPNDKpuA', x: 'YukioFPS', xIcon: '1671723359837773824/j_koG0tU.jpg', pov: 'twitch' }),
    p(14, { name: 'Biju', org: 'MURASH GAMING', twitch: 'bijusan', youtubeChannelId: 'UCelyu3V0ml45H3Ulm8RaaDw', x: 'Biju_valo', xIcon: '1639299533095186435/u_zoWmIW.jpg', pov: 'twitch' }),
  ]),
  team(15, [
    p(15, { name: 'なっち', role: 'streamer', twitch: 'nacchi081', youtubeChannelId: 'UC8n-KBKmcn3I0aKt-eyZ6cA', x: 'Nacchi081181', xIcon: '1426505624532131841/tv901qEz.jpg', pov: 'youtube' }),
    p(15, { name: 'VanilLa', org: 'Crazy Raccoon', twitch: 'cr_vanilla', youtubeChannelId: 'UCWueV72q02od55xENhVrI8g', x: 'VanilLaaa12', xIcon: '1898676240455991296/Jj5SbBnV.jpg', pov: 'twitch' }),
    p(15, { name: '花芽すみれ', vspoSlug: 'kaga-sumire', org: 'ぶいすぽっ！', twitch: 'kagasumire', youtubeChannelId: 'UCyLGcqYs7RsBb3L0SJfzGYA', x: 'sumire_kaga', xIcon: '2059036534641504256/TI1rsLx4.jpg', pov: 'youtube' }),
  ]),
  team(16, [
    p(16, { name: '小柳ロウ', org: 'にじさんじ', youtubeChannelId: 'UC6WFKwYptsxVue56Lx218vg', x: 'Rou_2434', xIcon: '1896530728017702913/EnkGuGDY.jpg', pov: 'youtube' }),
    p(16, { name: 'うぉっか', org: 'Crazy Raccoon', twitch: 'cr_wokka', youtubeChannelId: 'UCmvmF7CnMl6lLiRPUbKzAMg', x: 'sprWokka', xIcon: '1754248126578520065/l3-Y6L9m.jpg', pov: 'youtube' }),
    p(16, { name: '紡木こかげ', vspoSlug: 'tsumugi-kokage', org: 'ぶいすぽっ！', twitch: 'kokage_tsumugi', youtubeChannelId: 'UC-WX1CXssCtCtc2TNIRnJzg', x: 'kokage_tsumugi', xIcon: '1985270023305527296/rwq7HlFJ.jpg', pov: 'youtube' }),
  ]),
  team(17, [
    p(17, { name: '不破湊', org: 'にじさんじ', twitch: 'fuwaminato2434', youtubeChannelId: 'UC6wvdADTJ88OfIbJYIpAaDA', x: 'Fuwa_Minato', xIcon: '1780798620897615872/p7GEFyPW.jpg', pov: 'youtube' }),
    p(17, { name: 'でっぴー', role: 'streamer', twitch: 'depp0923', youtubeChannelId: 'UCPjqX0S97TTddejEXZMSNSw', x: 'depp0923', xIcon: '1922197599697645568/Cc4_4NWK.jpg', pov: 'youtube' }),
    p(17, { name: 'SqLA', org: 'RIDDLE ORDER', twitch: 'sqla223', youtubeChannelId: 'UCItf9xRYdHYlGwAw9JnsnJw', x: 'imsqla', xIcon: '1695920314843308032/aOWG0wmO.jpg', pov: 'twitch' }),
  ]),
  team(18, [
    p(18, { name: '胡桃のあ', vspoSlug: 'kurumi-noah', org: 'ぶいすぽっ！', twitch: '963noah', youtubeChannelId: 'UCIcAj6WkJ8vZ7DeJVgmeqKw', x: 'n0ah_kurumi', xIcon: '1907727455085015045/PBwEYx6D.jpg', pov: 'youtube' }),
    p(18, { name: '1tappy', role: 'streamer', twitch: '1tappytheworld', youtubeChannelId: 'UCR77BYqfZTZG_tusffddpnw', x: '1TAPPYTHEWORLD', xIcon: '1958124717073973249/aVU1S3hg.jpg', pov: 'youtube' }),
    p(18, { name: '樋口楓', org: 'にじさんじ', youtubeChannelId: 'UCsg-YqdqQ-KFF0LNk23BY4A', x: 'HiguchiKaede', xIcon: '1756331331351666688/KOnQTFEf.jpg', pov: 'youtube' }),
  ]),
  team(19, [
    p(19, { name: '夢野あかり', vspoSlug: 'yumeno-akari', org: 'ぶいすぽっ！', twitch: 'akarindao', youtubeChannelId: 'UCS5l_Y0oMVTjEos2LuyeSZQ', x: 'AKARINdaooo', xIcon: '1804138636423892995/8e6VfxvB.jpg', pov: 'twitch' }),
    p(19, { name: 'rpr', role: 'streamer', twitch: 'rprx', youtubeChannelId: 'UCcMCZ0PPqw-L9rU9LWhOazA', x: 'rpr', xIcon: '1708583369565442048/Xy0MYuO9.jpg', pov: 'twitch' }),
    p(19, { name: 'Ru', twitch: 'tie_ru', org: 'TIE', youtubeChannelId: 'UCY_qQE1SSMciTm6qG4pgkfg', x: 'Poulmt', xIcon: '1739589470276771840/JRVsEoL1.jpg', pov: 'youtube' }),
  ]),
  team(20, [
    p(20, { name: '4rmy', org: 'SBI e-Sports', twitch: '4rmy_o', youtubeChannelId: 'UC-KIOgJwiM1hfutuwM6zlMg', x: '4rmy_o', xIcon: '1847188715552362497/RkDlKci_.jpg', pov: 'youtube' }),
    p(20, { name: '小森めと', vspoSlug: 'komori-met', org: 'ぶいすぽっ！', twitch: 'met_komori', youtubeChannelId: 'UCzUNASdzI4PV5SlqtYwAkKQ', x: 'Met_Komori', xIcon: '1868231900919369728/SRXuyYfq.jpg', pov: 'youtube' }),
    p(20, { name: 'ラトナ・プティ', org: 'にじさんじ', twitch: 'petit2434', youtubeChannelId: 'UCIG9rDtgR45VCZmYnd-4DUw', x: 'ratna_petit', xIcon: '1768278794719424512/OWbV5Fe5.jpg', pov: 'youtube' }),
  ]),
  ] as readonly CampaignTeam[],
} as const;

export function campaignPlayers(): CampaignPlayer[] {
  return CR_CUP_APEX_11.teams.flatMap((t) => [...t.players]);
}

/** Roster slugs of the VSPO members in the cup, in team order. */
export function vspoSlugs(): string[] {
  return campaignPlayers().flatMap((pl) => (pl.vspoSlug ? [pl.vspoSlug] : []));
}

export function xProfileUrl(player: Pick<CampaignPlayer, 'x'>): string {
  return `https://x.com/${player.x}`;
}

/** The smallest variant; `avatarAt` (lib/img) swaps in the size a slot needs. */
export function xAvatarUrl(player: Pick<CampaignPlayer, 'xIcon'>): string {
  return `https://pbs.twimg.com/profile_images/${player.xIcon.replace(/\.(\w+)$/, '_normal.$1')}`;
}

/** Placement points for a final position in one match; null outside 1–20. */
export function placementPoints(position: number): number | null {
  return CR_CUP_APEX_11.format.placement.find((row) => position >= row.from && position <= row.to)?.points ?? null;
}

export function campaignTeam(number: number): CampaignTeam | null {
  return CR_CUP_APEX_11.teams.find((t) => t.number === number) ?? null;
}
