import { describe, expect, it } from 'vitest';
import { CR_CUP_APEX_11, vspoSlugs } from './cr-cup-apex-11';
import { POV_LIVE_IDENTITIES } from './pov-live-identities';
import { CUP_START_WINDOW_MS, cupStartHint, cupStartHosts } from './cup-start';

describe('cupStartHosts', () => {
  it('names the squad’s VSPO member for a POV identity whose team has one', () => {
    // Kamito (TEAM 12) plays with 八雲べに.
    expect(cupStartHosts('fc1d7b0a-b7e6-4092-ab8d-34a6b10b234d')).toEqual({ slugs: ['yakumo-beni'], titlePattern: CR_CUP_APEX_11.archiveTitlePattern });
    // 渋谷ハル, same squad; the id may arrive upper-cased from the URL.
    expect(cupStartHosts('69C40669-5D59-48FB-A60C-04DE13DC6088')?.slugs).toEqual(['yakumo-beni']);
  });

  it('names every VSPO member in the cup for a squad without one', () => {
    // でっぴー (TEAM 17: 不破湊, でっぴー, SqLA).
    expect(cupStartHosts('042d28ac-9bcc-4b23-a4ee-e0ad533109b9')?.slugs).toEqual(vspoSlugs());
    expect(vspoSlugs()).toHaveLength(9);
  });

  it('knows nothing for identities outside the approved POV bindings', () => {
    expect(cupStartHosts('11111111-1111-4111-8111-111111111111')).toBeNull();
    expect(cupStartHosts('')).toBeNull();
  });

  it('binds every approved identity to a non-VSPO roster player', () => {
    for (const identity of Object.values(POV_LIVE_IDENTITIES)) {
      const hosts = cupStartHosts(identity);
      expect(hosts).not.toBeNull();
      expect(hosts!.slugs.length).toBeGreaterThan(0);
      expect(hosts!.slugs.every((slug) => vspoSlugs().includes(slug))).toBe(true);
    }
  });

  it('is the owner-approved thirty minutes', () => {
    expect(CUP_START_WINDOW_MS).toBe(30 * 60_000);
  });
});

describe('cupStartHint', () => {
  const live = (videoId: string) => ({ platform: 'youtube', videoId, viewers: null }) as const;
  const squad = (vspo: string | null, vspoVideo: string | null) => ({
    players: [
      { vspoSlug: null, live: null },
      { vspoSlug: vspo, live: vspo && vspoVideo ? live(vspoVideo) : null },
      { vspoSlug: null, live: !vspo && vspoVideo ? live(vspoVideo) : null },
    ],
  });

  it('names the squad’s live VSPO member and their broadcast', () => {
    expect(cupStartHint(squad('yakumo-beni', 'v1'), [squad('yakumo-beni', 'v1')])).toBe('yakumo-beni:v1');
    expect(cupStartHint(squad('yakumo-beni', null), [squad('yakumo-beni', null), squad('ichinose-uruha', 'v9')])).toBe('');
  });

  it('names every live VSPO member in the cup for a squad without one, sorted', () => {
    expect(cupStartHint(squad(null, null), [squad(null, null), squad('yakumo-beni', 'v2'), squad('ichinose-uruha', 'v1')])).toBe('ichinose-uruha:v1,yakumo-beni:v2');
    expect(cupStartHint(squad(null, null), [squad(null, null), squad('yakumo-beni', null)])).toBe('');
    // A non-VSPO player's own roster state is never a cup start.
    expect(cupStartHint(squad(null, 'v1'), [squad(null, 'v1')])).toBe('');
  });

  it('changes with the host’s broadcast, so a restart is a new go-live', () => {
    expect(cupStartHint(squad('yakumo-beni', 'v1'), [])).not.toBe(cupStartHint(squad('yakumo-beni', 'v2'), []));
  });
});
