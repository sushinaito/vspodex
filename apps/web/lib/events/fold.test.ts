import { describe, expect, it } from 'vitest';
import {
  attachSiblingEventIds,
  eventTagBase,
  foldEventGroups,
  type FoldableEvent,
} from './fold';

type Roster = { id: string; channel: { id: string } };

const pov = (streamId: string, channelId: string): Roster => ({
  id: streamId,
  channel: { id: channelId },
});

const ev = (over: Partial<FoldableEvent<Roster>> & { eventId: string }): FoldableEvent<Roster> => ({
  eventTag: null,
  title: `event ${over.eventId}`,
  description: null,
  bannerHidden: false,
  roster: [],
  ...over,
});

describe('foldEventGroups', () => {
  it('folds team sub-events sharing a tag base into one group', () => {
    const groups = foldEventGroups([
      ev({ eventId: 'e4', eventTag: 'レオカスT4', roster: [pov('s1', 'c1')] }),
      ev({ eventId: 'e9', eventTag: 'レオカスT9', roster: [pov('s2', 'c2')] }),
      ev({ eventId: 'e2', eventTag: 'レオカスT2', roster: [pov('s3', 'c3'), pov('s4', 'c4')] }),
    ]);
    expect(groups).toHaveLength(1);
    const g = groups[0]!;
    // Four teams of one-or-two live POVs each is four people in ONE event —
    // the whole point of the fold: per-event counting would show 1,1,2.
    expect(g.roster.map((r) => r.id).sort()).toEqual(['s1', 's2', 's3', 's4']);
    expect(g.eventIds.sort()).toEqual(['e2', 'e4', 'e9']);
    // Umbrella name, not "…T4".
    expect(g.title).toBe('レオカス');
  });

  it('does not fold a lone tag that merely ends in T<digits>', () => {
    const groups = foldEventGroups([
      ev({ eventId: 'a', eventTag: 'APEXT2', roster: [pov('s1', 'c1')] }),
      ev({ eventId: 'b', eventTag: '夏祭り', roster: [pov('s2', 'c2')] }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.find((g) => g.eventId === 'a')!.title).toBe('event a');
  });

  it('keeps null-tag (collab_overlap) events as singletons', () => {
    const groups = foldEventGroups([
      ev({ eventId: 'a', eventTag: null, roster: [pov('s1', 'c1')] }),
      ev({ eventId: 'b', eventTag: null, roster: [pov('s2', 'c2')] }),
    ]);
    expect(groups).toHaveLength(2);
  });

  it('adopts the first curated description, its hide flag, and its event id as representative', () => {
    const groups = foldEventGroups([
      ev({ eventId: 'e1', eventTag: 'カスタムT1', roster: [pov('s1', 'c1')] }),
      ev({
        eventId: 'e2',
        eventTag: 'カスタムT2',
        description: { ja: '説明' },
        bannerHidden: true,
        roster: [pov('s2', 'c2')],
      }),
    ]);
    const g = groups[0]!;
    expect(groups).toHaveLength(1);
    expect(g.description).toEqual({ ja: '説明' });
    expect(g.bannerHidden).toBe(true);
    expect(g.eventId).toBe('e2');
  });

  it('dedupes the same channel appearing across sibling team events', () => {
    const groups = foldEventGroups([
      ev({ eventId: 'e1', eventTag: 'XT1', roster: [pov('s1', 'c1')] }),
      ev({ eventId: 'e2', eventTag: 'XT2', roster: [pov('s2', 'c1'), pov('s3', 'c3')] }),
    ]);
    expect(groups[0]!.roster.map((r) => r.id)).toEqual(['s1', 's3']);
  });

  it('a bare-tag event (rule violation, but possible) folds into its team group', () => {
    const groups = foldEventGroups([
      ev({ eventId: 'bare', eventTag: 'レオカス', roster: [pov('s1', 'c1')] }),
      ev({ eventId: 'e1', eventTag: 'レオカスT1', roster: [pov('s2', 'c2')] }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.eventIds.sort()).toEqual(['bare', 'e1']);
  });

  it('exposes the tag base for every tagged group, folded or not, and null for untagged', () => {
    const groups = foldEventGroups([
      ev({ eventId: 'e4', eventTag: 'レオカスT4', roster: [pov('s1', 'c1')] }),
      ev({ eventId: 'e9', eventTag: 'レオカスT9', roster: [pov('s2', 'c2')] }),
      ev({ eventId: 'lone', eventTag: 'APEXT2', roster: [pov('s3', 'c3')] }),
      ev({ eventId: 'plain', eventTag: '夏祭り', roster: [pov('s4', 'c4')] }),
      ev({ eventId: 'overlap', eventTag: null, roster: [pov('s5', 'c5')] }),
    ]);
    const byKey = new Map(groups.map((g) => [g.groupKey, g.tagBase]));
    expect(byKey.get('tag:レオカス')).toBe('レオカス');
    // Not folded (only one live event with that base) — but the base is
    // still reported so offline siblings can be resolved.
    expect(byKey.get('lone')).toBe('APEX');
    expect(byKey.get('plain')).toBe('夏祭り');
    expect(byKey.get('overlap')).toBeNull();
    expect(eventTagBase('レオカスT12')).toBe('レオカス');
    expect(eventTagBase('レオカス')).toBe('レオカス');
    expect(eventTagBase(null)).toBeNull();
  });
});

describe('attachSiblingEventIds', () => {
  it('keeps a link minted against a now-offline team sub-event resolving', () => {
    // Earlier: four teams live, the routine curated T4, so the fold's
    // representative was e4 and the picker minted `mv=e4~…`. Now only T9
    // still has ≥2 live POVs: e4 has no live stream, is absent from the
    // candidates, and the fold collapses to a lone e9 group.
    const groups = foldEventGroups([
      ev({ eventId: 'e9', eventTag: 'レオカスT9', roster: [pov('s1', 'c1'), pov('s2', 'c2')] }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.eventIds).toEqual(['e9']);

    const merged = attachSiblingEventIds(groups, [
      { eventId: 'e4', eventTag: 'レオカスT4' },
      { eventId: 'e9', eventTag: 'レオカスT9' },
      { eventId: 'e2', eventTag: 'レオカスT2' },
      { eventId: 'bare', eventTag: 'レオカス' },
      // Shares the string prefix a `starts_with` prefetch returns, but a
      // different tag base — must NOT join the family.
      { eventId: 'custom', eventTag: 'レオカスタム' },
      { eventId: 'overlap', eventTag: null },
    ]);
    const g = merged[0]!;
    expect(g.eventIds.sort()).toEqual(['bare', 'e2', 'e4', 'e9']);
    // The e4-minted link now validates by membership while the event is live.
    expect(g.eventIds.includes('e4')).toBe(true);
    // Everything else about the group is untouched: representative id, live
    // roster, fold structure, curation.
    expect(g.eventId).toBe('e9');
    expect(g.roster.map((r) => r.id)).toEqual(['s1', 's2']);
    expect(g.groupKey).toBe('e9');
    expect(g.description).toBeNull();
    expect(g.bannerHidden).toBe(false);
  });

  it('leaves untagged groups and groups with no siblings alone', () => {
    const groups = foldEventGroups([
      ev({ eventId: 'a', eventTag: null, roster: [pov('s1', 'c1'), pov('s2', 'c2')] }),
      ev({ eventId: 'b', eventTag: '夏祭り', roster: [pov('s3', 'c3'), pov('s4', 'c4')] }),
    ]);
    const merged = attachSiblingEventIds(groups, [
      { eventId: 'b', eventTag: '夏祭り' },
      { eventId: 'e4', eventTag: 'レオカスT4' },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged.find((g) => g.eventId === 'a')!.eventIds).toEqual(['a']);
    expect(merged.find((g) => g.eventId === 'b')!.eventIds).toEqual(['b']);
  });
});
