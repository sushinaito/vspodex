import { describe, expect, it, vi } from 'vitest';
import { AVATAR_QUOTA_MARGIN, AVATAR_UNITS_PER_DAY, avatarUrl, createAvatarAdmission, createRosterAvatars, ROSTER_AVATARS_SQL } from './roster-avatars';

// Oct 14: Lisa's and Mimi's thumbnails drew a fourth member, 銀城サイネ, named in no title, description or X post. The
// instant reviewer's thumbnail check compares a thumbnail with the roster's own avatars. Anthropic fetches every image
// by URL, so no image byte leaves the worker (Render bills its outbound bandwidth); Twitch's image host refuses that
// fetcher (robots.txt), so each member's YouTube channel avatar is used, read once a day (channels.list: one quota unit
// for up to 50 channels).
const UC = (n: number) => 'UC' + String(n).padStart(22, '0');
const rows = [
  { channel_id: 'c1', slug: 'ginjo-saine', name: '銀城サイネ', youtube_id: UC(1) },
  { channel_id: 'c2', slug: 'hanabusa-lisa', name: '英リサ.Hanabusa Lisa', youtube_id: UC(2) },
  { channel_id: 'c3', slug: 'no-avatar', name: 'No Avatar', youtube_id: UC(3) },
  { channel_id: 'c4', slug: 'bad-id', name: 'Bad', youtube_id: 'not-a-channel' },
];
const profiles = new Map([
  [UC(1), { avatarUrl: 'https://yt3.ggpht.com/1GsQmWJZ_ABGy-QkyuVM59=s800-c-k-c0x00ffffff-no-rj' }],
  [UC(2), { avatarUrl: 'https://yt3.googleusercontent.com/Lisa-abc_123=s88-c-k-c0x00ffffff-no-rj' }],
  [UC(3), { avatarUrl: 'https://static-cdn.jtvnw.net/jtv_user_pictures/x-profile_image-300x300.png' }],
]);

describe('roster avatars for the thumbnail check', () => {
  it('keeps only YouTube avatar URLs Anthropic can fetch, at 240 px', () => {
    expect(avatarUrl('https://yt3.ggpht.com/1GsQmWJZ_ABGy-QkyuVM59=s800-c-k-c0x00ffffff-no-rj')).toBe('https://yt3.ggpht.com/1GsQmWJZ_ABGy-QkyuVM59=s240-c-k-c0x00ffffff-no-rj');
    expect(avatarUrl('https://yt3.googleusercontent.com/abc')).toBe('https://yt3.googleusercontent.com/abc=s240-c-k-c0x00ffffff-no-rj');
    for (const bad of ['https://static-cdn.jtvnw.net/a.png', 'http://yt3.ggpht.com/a', 'https://yt3.ggpht.com.evil.example/a', 'https://yt3.ggpht.com/a b', 'https://yt3.ggpht.com/a?x=1', null, 7])
      expect(avatarUrl(bad)).toBeNull();
  });

  it("reads the roster's YouTube channels from D1 and their avatars once, in one channels.list batch, then serves the cache for a day", async () => {
    let t = 0;
    const query = vi.fn(async () => rows);
    const fetchProfiles = vi.fn(async () => profiles);
    const avatars = createRosterAvatars({ query, fetchProfiles, now: () => t });
    const first = await avatars();
    expect(first).toEqual([
      { channel_id: 'c1', slug: 'ginjo-saine', name: '銀城サイネ', url: 'https://yt3.ggpht.com/1GsQmWJZ_ABGy-QkyuVM59=s240-c-k-c0x00ffffff-no-rj' },
      { channel_id: 'c2', slug: 'hanabusa-lisa', name: '英リサ.Hanabusa Lisa', url: 'https://yt3.googleusercontent.com/Lisa-abc_123=s240-c-k-c0x00ffffff-no-rj' },
    ]);
    expect(query).toHaveBeenCalledWith(ROSTER_AVATARS_SQL, []);
    expect(fetchProfiles).toHaveBeenCalledWith([UC(1), UC(2), UC(3)]); // a malformed channel id is never sent
    t += 23 * 3_600_000;
    expect(await avatars()).toEqual(first);
    expect(fetchProfiles).toHaveBeenCalledTimes(1);
    t += 2 * 3_600_000;
    await avatars();
    expect(fetchProfiles).toHaveBeenCalledTimes(2);
  });

  it('shares one refresh between concurrent callers, and after a failure keeps the last list and retries after 30 minutes', async () => {
    let t = 0, fail = false;
    const fetchProfiles = vi.fn(async () => { if (fail) throw new Error('quota'); return profiles; });
    const warn = vi.fn();
    const avatars = createRosterAvatars({ query: async () => rows, fetchProfiles, now: () => t, log: { warn } });
    const [a, b] = await Promise.all([avatars(), avatars()]);
    expect(a).toEqual(b);
    expect(fetchProfiles).toHaveBeenCalledTimes(1);
    t += 25 * 3_600_000; fail = true;
    expect(await avatars()).toEqual(a);
    expect(warn).toHaveBeenCalledTimes(1);
    t += 10 * 60_000;
    await avatars();
    expect(fetchProfiles).toHaveBeenCalledTimes(2); // no retry within 30 minutes
    t += 25 * 60_000; fail = false;
    await avatars();
    expect(fetchProfiles).toHaveBeenCalledTimes(3);
  });

  // Codex round 5 of #1517: the refresh spends YouTube quota, so it is admitted first: only while the shared quota is in
  // its normal mode, and only after its units (one channels.list per 50 channels) are taken from a durable day counter,
  // so restarts and retries cannot spend more than that counter allows. A refused refresh keeps the last list and is
  // tried again after 30 minutes.
  it('admits each refresh for its channels.list units first, and keeps the last list when refused', async () => {
    let t = 0, allow = true;
    const admit = vi.fn(async () => allow);
    const fetchProfiles = vi.fn(async () => profiles);
    const warn = vi.fn();
    const many = Array.from({ length: 55 }, (_, i) => ({ channel_id: 'c' + i, slug: 's' + i, name: 'n' + i, youtube_id: UC(i < 2 ? i + 1 : 100 + i) }));
    const avatars = createRosterAvatars({ query: async () => many, fetchProfiles, admit, now: () => t, log: { warn } });
    const first = await avatars();
    expect(admit).toHaveBeenCalledWith(2); // 55 channels: two channels.list calls
    expect(first.map(a => a.slug)).toEqual(['s0', 's1']);
    t += 25 * 3_600_000; allow = false;
    expect(await avatars()).toEqual(first);
    expect(fetchProfiles).toHaveBeenCalledTimes(1); // refused: no YouTube call
    expect(warn).toHaveBeenCalledTimes(1);
    t += 10 * 60_000;
    await avatars();
    expect(admit).toHaveBeenCalledTimes(2); // not asked again within 30 minutes
    t += 25 * 60_000; allow = true;
    await avatars();
    expect(fetchProfiles).toHaveBeenCalledTimes(2);
    const small = createRosterAvatars({ query: async () => rows, fetchProfiles, admit, now: () => 0 });
    await small();
    expect(admit).toHaveBeenLastCalledWith(1);
  });

  it('a first failure gives an empty list (the check then reports itself unavailable)', async () => {
    const avatars = createRosterAvatars({ query: async () => { throw new Error('d1'); }, fetchProfiles: async () => profiles, now: () => 0 });
    expect(await avatars()).toEqual([]);
  });

  it('reads only active, approved roster channels with a YouTube link, bounded', () => {
    expect(ROSTER_AVATARS_SQL).toMatch(/is_active=1/);
    expect(ROSTER_AVATARS_SQL).toMatch(/review_status='approved'/);
    expect(ROSTER_AVATARS_SQL).toMatch(/platform='youtube'/);
    expect(ROSTER_AVATARS_SQL).toMatch(/LIMIT 60/);
  });

  // Codex round 6 of #1517: a refresh must leave room below the live-only cliff (80% of the background allowance), so it
  // never tips live discovery into rationing, and its day counter follows Google's Pacific quota day (the snapshot's),
  // so one billing day never gets two allowances.
  it('admits a refresh only with room below the live-only cliff, counted on the Pacific quota day', async () => {
    const take = vi.fn(async (_day: string, _units: number, _limit: number) => true);
    const snap = (used: number, mode = 'normal') => ({ mode, backgroundUnitsUsed: used, backgroundLimit: 50_000, usageDate: '2026-10-14' });
    let s: Record<string, unknown> = snap(10_000);
    const admit = createAvatarAdmission({ quota: async () => s as any, take });
    expect(await admit(2)).toBe(true);
    expect(take).toHaveBeenLastCalledWith('2026-10-14', 2, AVATAR_UNITS_PER_DAY);
    // 80% of 50,000 is 40,000: the refresh and its margin (the snapshot can be 30 s old) must fit below it.
    s = snap(40_000 - AVATAR_QUOTA_MARGIN - 2); expect(await admit(2)).toBe(false);
    s = snap(40_000 - AVATAR_QUOTA_MARGIN - 3); expect(await admit(2)).toBe(true);
    s = snap(1_000, 'live-only'); expect(await admit(1)).toBe(false);
    s = snap(1_000, 'stop'); expect(await admit(1)).toBe(false);
    for (const bad of [{ ...snap(1_000), backgroundLimit: 0 }, snap(Number.NaN), { ...snap(1_000), usageDate: '2026-10-14T00' }]) { s = bad; expect(await admit(1)).toBe(false); }
    expect(take).toHaveBeenCalledTimes(2);
    take.mockResolvedValueOnce(false); s = snap(1_000); expect(await admit(1)).toBe(false);
    expect(AVATAR_UNITS_PER_DAY).toBe(20);
    expect(AVATAR_QUOTA_MARGIN).toBeGreaterThanOrEqual(50);
  });
});
