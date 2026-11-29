import { describe, expect, it } from 'vitest';
import {
  mergeWatchExtraCandidates,
  selectMvActivation,
  shouldOfferMultiViewSuggest,
} from './multi-view-deep-link';
import { extraCandidatesFromLiveCollaborators } from './multi-view-suggest';
import type { OngoingEventMultiView } from '@/lib/events/ongoing';

const EV = '367a5c55-7729-4948-b0f2-0967cf44222a';
const PRIMARY = '11111111-2222-3333-4444-555555555555';
const OTHER = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const GUEST = 'cccccccc-dddd-eeee-ffff-000000000000';

function rosterStream(id: string): OngoingEventMultiView['roster'][number] {
  return {
    id,
    platform: 'youtube',
    platformVideoId: `vid-${id.slice(0, 8)}`,
    title: 'live',
    thumbnailUrl: null,
    concurrentViewers: 10,
    channel: {
      id: `ch-${id.slice(0, 8)}`,
      slug: `slug-${id.slice(0, 8)}`,
      displayName: 'Talent',
      avatarUrl: null,
      platformHandle: null,
    },
  };
}

function event(overrides?: Partial<OngoingEventMultiView>): OngoingEventMultiView {
  return {
    eventId: EV,
    eventIds: [EV],
    title: 'Scrim',
    description: { en: 'scrim' },
    roster: [rosterStream(PRIMARY), rosterStream(OTHER)],
    externals: [],
    bannerHidden: false,
    ...overrides,
  };
}

describe('shouldOfferMultiViewSuggest', () => {
  it('offers the nudge on a plain watch page', () => {
    expect(shouldOfferMultiViewSuggest(null)).toBe(true);
    expect(shouldOfferMultiViewSuggest(undefined)).toBe(true);
    expect(shouldOfferMultiViewSuggest([])).toBe(true);
  });

});

describe('selectMvActivation', () => {
  it('keeps live event secondaries and drops the implicit primary stream tile', () => {
    const mv = selectMvActivation(
      {
        eventId: EV,
        items: [
          { kind: 'stream', candidateId: OTHER },
          { kind: 'stream', candidateId: PRIMARY },
        ],
      },
      event(),
      PRIMARY,
    );
    expect(mv?.activation).toEqual([{ kind: 'stream', candidateId: OTHER }]);
    expect(shouldOfferMultiViewSuggest(mv?.activation)).toBe(false);
  });

  it('returns null (and so still offers the nudge) when nothing survived', () => {
    const mv = selectMvActivation(
      { eventId: EV, items: [{ kind: 'stream', candidateId: GUEST }] },
      event(),
      PRIMARY,
    );
    expect(mv).toBeNull();
    expect(shouldOfferMultiViewSuggest(mv?.activation)).toBe(true);
  });
});

describe('mergeWatchExtraCandidates', () => {
  it('keeps a suggested roster collaborator that is not in the event extras', () => {
    const eventExtras = [rosterStream(OTHER)];
    const rosterExtras = [rosterStream(GUEST)];
    expect(mergeWatchExtraCandidates(PRIMARY, eventExtras, rosterExtras)).toEqual([
      eventExtras[0],
      rosterExtras[0],
    ]);
  });

  it('drops the page primary and keeps the first copy of a duplicate id', () => {
    const eventCopy = rosterStream(OTHER);
    const rosterCopy = { ...rosterStream(OTHER), title: 'later roster copy' };
    expect(
      mergeWatchExtraCandidates(PRIMARY, [rosterStream(PRIMARY), eventCopy], [rosterCopy]),
    ).toEqual([eventCopy]);
  });
});

describe('extraCandidatesFromLiveCollaborators', () => {
  it('extracts roster tile payloads and ignores externals', () => {
    const candidate = rosterStream(GUEST);
    expect(
      extraCandidatesFromLiveCollaborators([
        {
          kind: 'roster',
          streamId: GUEST,
          channelDisplayName: 'Talent',
          channelAvatarUrl: null,
          candidate,
        },
        {
          kind: 'external',
          streamId: 'eeeeeeee-ffff-0000-1111-222222222222',
          channelDisplayName: 'Guest',
          channelAvatarUrl: null,
        },
      ]),
    ).toEqual([candidate]);
  });
});
