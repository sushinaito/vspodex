import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CR_CUP_APEX_11, campaignPlayers, placementPoints, vspoSlugs, xAvatarUrl, xProfileUrl } from './cr-cup-apex-11';

const SEED = readFileSync(
  fileURLToPath(new URL('../../../worker/src/cli/seed-vspo.ts', import.meta.url)),
  'utf8',
);

/** The identity fields of one seed row, from the line that opens it. */
function seedIdentity(slug: string) {
  const line = SEED.split('\n').find((l) => l.includes(`slug: '${slug}'`));
  if (!line) throw new Error(`no seed row for ${slug}`);
  const field = (name: string) => line.match(new RegExp(`\\b${name}: '([^']+)'`))?.[1] ?? null;
  return { twitchLogin: field('twitchLogin'), youtubeChannelId: field('youtubeChannelId'), youtubeHandle: field('youtubeHandle') };
}

describe('CR Cup Apex #11 roster', () => {
  const { teams } = CR_CUP_APEX_11;

  it('has the announced 20 teams of three, numbered 1–20 in order', () => {
    expect(teams.map((t) => t.number)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    for (const team of teams) expect(team.players, `team ${team.number}`).toHaveLength(3);
  });

  it('lists 60 distinct players', () => {
    const names = campaignPlayers().map((p) => p.name);
    expect(names).toHaveLength(60);
    expect(new Set(names).size).toBe(60);
  });

  it('marks exactly the nine VSPO members, one per VSPO team, by roster slug', () => {
    const vspo = campaignPlayers().filter((p) => p.vspoSlug);
    expect(vspo.map((p) => [p.team, p.name])).toEqual([
      [4, '一ノ瀬うるは'],
      [8, '猫汰つな'],
      [9, '橘ひなの'],
      [12, '八雲べに'],
      [15, '花芽すみれ'],
      [16, '紡木こかげ'],
      [18, '胡桃のあ'],
      [19, '夢野あかり'],
      [20, '小森めと'],
    ]);
    expect(vspoSlugs()).toHaveLength(9);
    // A typo here would silently drop that member's live data.
    for (const slug of vspoSlugs()) expect(SEED, slug).toContain(`slug: '${slug}'`);
  });

  it('gives every player a playable POV on a channel that exists', () => {
    for (const p of campaignPlayers()) {
      expect(p.twitch || p.youtubeChannelId, p.name).toBeTruthy();
      if (p.twitch) expect(p.twitch, p.name).toMatch(/^[a-z0-9_]{3,25}$/);
      if (p.youtubeChannelId) expect(p.youtubeChannelId, p.name).toMatch(/^UC[\w-]{22}$/);
      if (p.pov === 'twitch') expect(p.twitch, p.name).toBeTruthy();
      else expect(p.youtubeChannelId, p.name).toBeTruthy();
    }
  });

  it('carries every platform identity the roster seed has for each VSPO member', () => {
    for (const p of campaignPlayers().filter((x) => x.vspoSlug)) {
      const seed = seedIdentity(p.vspoSlug!);
      // A missing identity is a mismatch too: the POV tile could not follow
      // a member who goes live on that platform.
      expect(p.twitch ?? null, `${p.name} twitch`).toBe(seed.twitchLogin);
      if (seed.youtubeChannelId) expect(p.youtubeChannelId ?? null, `${p.name} youtube`).toBe(seed.youtubeChannelId);
      // Handle-only seed rows are resolved to a UC… id by the worker; the
      // campaign still needs one of its own.
      if (seed.youtubeHandle) expect(p.youtubeChannelId, `${p.name} youtube (handle ${seed.youtubeHandle})`).toMatch(/^UC[\w-]{22}$/);
    }
  });

  it('reads the seed identities it compares against', () => {
    expect(seedIdentity('yakumo-beni')).toEqual({ twitchLogin: 'yakumobeni', youtubeChannelId: 'UCjXBuHmWkieBApgBhDuJMMQ', youtubeHandle: null });
    expect(seedIdentity('komori-met')).toEqual({ twitchLogin: 'met_komori', youtubeChannelId: null, youtubeHandle: 'Met_Komori' });
  });

  it('has an affiliation or a role for everyone', () => {
    for (const p of campaignPlayers()) {
      expect(Boolean(p.org) !== Boolean(p.role), p.name).toBe(true);
    }
  });
});

/** The seed row's X handle: the first `xHandle` between this slug and the next row. */
function seedXHandle(slug: string): string | null {
  const row = SEED.slice(SEED.indexOf(`slug: '${slug}'`)).split(/\bslug: '/)[1] ?? '';
  return row.match(/\bxHandle: '([^']+)'/)?.[1] ?? null;
}

describe('X identities', () => {
  it('gives all 60 players a distinct X handle', () => {
    const handles = campaignPlayers().map((p) => p.x);
    for (const p of campaignPlayers()) expect(p.x, p.name).toMatch(/^[A-Za-z0-9_]{1,15}$/);
    expect(new Set(handles.map((h) => h.toLowerCase())).size).toBe(60);
    expect(xProfileUrl(campaignPlayers()[1]!)).toBe('https://x.com/hikakin');
  });

  it('pins an X profile image for every player, on the one host the CSP allows', () => {
    const urls = campaignPlayers().map((p) => xAvatarUrl(p));
    for (const [i, url] of urls.entries()) {
      expect(url, campaignPlayers()[i]!.name).toMatch(/^https:\/\/pbs\.twimg\.com\/profile_images\/\d+\/[\w-]+_normal\.(jpg|png)$/);
    }
    // One image per person: a copy-pasted row would show someone else's face.
    expect(new Set(urls).size).toBe(60);
  });

  it("uses the roster seed's X handle for every VSPO member", () => {
    for (const p of campaignPlayers().filter((x) => x.vspoSlug)) {
      expect(p.x, p.name).toBe(seedXHandle(p.vspoSlug!));
    }
    expect(seedXHandle('kaga-sumire')).toBe('sumire_kaga');
  });
});

describe('announced format', () => {
  const { format } = CR_CUP_APEX_11;

  it('scores every placement from 1 to 20 exactly once', () => {
    const covered = format.placement.flatMap((row) => Array.from({ length: row.to - row.from + 1 }, (_, i) => row.from + i));
    expect(covered).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('matches the published point table', () => {
    expect(Array.from({ length: 20 }, (_, i) => placementPoints(i + 1))).toEqual([12, 9, 7, 5, 4, 3, 3, 2, 2, 2, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]);
    expect(placementPoints(0)).toBeNull();
    expect(placementPoints(21)).toBeNull();
    expect(format.killPoints).toBe(1);
  });

  it('is match point at 50 with kills capped at 6 for the first three matches', () => {
    expect(format.matchPoint).toBe(50);
    expect(format.killCap).toEqual({ untilMatch: 3, points: 6 });
    expect(format.mapRotationEvery).toBe(2);
    expect(format.tiebreakMatches).toBe(5);
  });
});

describe('event archive association', () => {
  const matches = (title: string) => new RegExp(CR_CUP_APEX_11.archiveTitlePattern, 'i').test(title);

  it.each([
    '【APEX】CRカップ本番！ #くらすぽWIN【ぶいすぽ/一ノ瀬うるは】',
    '【 Apex Legends 】CR CUP 本番【ぶいすぽっ！/橘ひなの】',
    '【APEX】crcup本番 w/ ボドカ',
    'Crazy Raccoon Cup Apex Legends 本番',
    '【くらかぷ】本番！',
  ])('accepts the event broadcast %s', (title) => expect(matches(title)).toBe(true));

  it.each([
    '【APEX】ランクマッチ【ぶいすぽ/小森めと】',
    '【 APEX 】ぶいすぽGG 本番！',
    '【雑談】お疲れ様会',
    'SCREAM Cup practice',
  ])('rejects an unrelated broadcast %s', (title) => expect(matches(title)).toBe(false));

  it('only looks for the archive around the start of the main event', () => {
    const start = Date.parse(CR_CUP_APEX_11.archiveWindow.from);
    const end = Date.parse(CR_CUP_APEX_11.archiveWindow.to);
    const main = Date.parse(CR_CUP_APEX_11.mainEventAt);
    expect(main - start).toBe(3 * 3600_000);
    expect(end - main).toBe(1 * 3600_000);
  });
});

describe('official broadcast', () => {
  it('pins at most one exact YouTube video, and only a valid id', () => {
    const { videoId } = CR_CUP_APEX_11.broadcast;
    expect(videoId === null || /^[\w-]{11}$/.test(videoId)).toBe(true);
  });

  it('goes on air shortly before the main event and ends with the day', () => {
    const { onAirFrom, onAirUntil } = CR_CUP_APEX_11.broadcast;
    expect(Date.parse(CR_CUP_APEX_11.mainEventAt) - Date.parse(onAirFrom)).toBe(45 * 60_000);
    expect(onAirUntil).toBe(CR_CUP_APEX_11.resultsFromAt);
  });
});
