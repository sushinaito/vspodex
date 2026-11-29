import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HomeFeed } from './_home-feed';
import type { StreamCardRow } from '@/lib/streams/card-projection';

const reads = vi.hoisted(() => ({ snapshot: vi.fn(), collaborators: vi.fn() }));
vi.mock('@/lib/streams/queries', () => ({
  listHomeFeedSnapshot: reads.snapshot,
  HOME_FEED_LIMITS: { live: 30, upcoming: 30, recent: 30 },
  getPollFreshness: vi.fn(),
}));
vi.mock('@/lib/collaborators/queries', () => ({ getStreamCollaboratorBriefs: reads.collaborators }));
vi.mock('@/lib/i18n-server', () => ({ tFor: () => (key: string) => key }));
vi.mock('@/components/console/page-shell', () => ({ ConsolePageShell: 'ConsolePageShell' }));
vi.mock('@/components/console/hero', () => ({ ConsoleHero: 'ConsoleHero' }));
vi.mock('@/components/console/grid', () => ({ ConsoleGrid: 'ConsoleGrid' }));
vi.mock('@/components/feed-categories', () => ({ FeedCategories: 'FeedCategories' }));
vi.mock('@/components/home-feed-snapshot', () => ({ HomeFeedSnapshot: 'HomeFeedSnapshot' }));
vi.mock('@/components/stale-banner', () => ({ StaleBanner: 'StaleBanner' }));
vi.mock('./_ongoing-event-rail', () => ({ OngoingEventRail: 'OngoingEventRail' }));

function findBody(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findBody(child);
      if (found) return found;
    }
  } else if (isValidElement<Record<string, unknown>>(node)) {
    if (typeof node.type === 'function' && 'filterOpts' in node.props) return node;
    return findBody(node.props.children as ReactNode);
  }
}

async function renderFeed(props: Parameters<typeof HomeFeed>[0]) {
  const body = findBody(await HomeFeed(props))!;
  const render = body.type as (props: Record<string, unknown>) => Promise<ReactElement<{
    snapshotAtMs: number;
    children: ReactElement<{ counts: Record<string, number> }>;
  }>>;
  return render(body.props);
}

const tsuna: StreamCardRow = {
  id: 'tsuna-stream', platform: 'youtube', platformVideoId: 'tsuna-video',
  title: 'Tsuna scheduled', status: 'scheduled', scheduledStartAt: new Date('2026-09-12T06:30:00Z'),
  actualStartAt: null, actualEndAt: null, thumbnailUrl: null, concurrentViewers: null,
  channel: { id: 'tsuna', slug: 'nekota-tsuna', displayName: 'Tsuna', avatarUrl: null, accentColor: null, country: 'JP' },
  game: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  reads.snapshot.mockResolvedValue({ snapshotAtMs: 123, live: [], upcoming: [tsuna], recent: [] });
  reads.collaborators.mockResolvedValue(new Map());
});

describe('home feed snapshot integration', () => {
  it('keeps the cached query marker and scopes the guard to locale and filters', async () => {
    const rendered = await renderFeed({ locale: 'ja', branch: 'JP', game: 'apex' });
    expect(reads.snapshot).toHaveBeenCalledTimes(1);
    expect(reads.snapshot).toHaveBeenCalledWith({ branchFilter: 'JP', gameFilter: 'apex' });
    expect(rendered.type).toBe('HomeFeedSnapshot');
    expect(rendered.key).toBe(JSON.stringify(['ja', 'JP', 'apex']));
    expect(rendered.props.snapshotAtMs).toBe(123);
    expect(rendered.props.children.type).toBe('FeedCategories');
    expect(rendered.props.children.props.counts).toEqual({ live: 0, upcoming: 1, recent: 0 });
    expect(reads.collaborators).toHaveBeenCalledTimes(1);
    expect(reads.collaborators).toHaveBeenCalledWith(['tsuna-stream']);
  });

  it('keeps an empty result inside the same snapshot guard without decorating rows', async () => {
    reads.snapshot.mockResolvedValue({ snapshotAtMs: 124, live: [], upcoming: [], recent: [] });
    const rendered = await renderFeed({ locale: 'en', branch: null, game: null });
    expect(rendered.type).toBe('HomeFeedSnapshot');
    expect(rendered.key).toBe(JSON.stringify(['en', null, null]));
    expect(rendered.props.snapshotAtMs).toBe(124);
    expect(reads.collaborators).not.toHaveBeenCalled();
  });

  it('does not turn a failed snapshot read into a newer empty feed', async () => {
    reads.snapshot.mockRejectedValue(new Error('database unavailable'));
    await expect(renderFeed({ locale: 'en', branch: null, game: null })).rejects.toThrow('database unavailable');
    expect(reads.snapshot).toHaveBeenCalledTimes(1);
    expect(reads.collaborators).not.toHaveBeenCalled();
  });
});

type Part = ReactElement<Record<string, unknown>>;
type HeroRow = { id: string; isMembersOnly?: boolean };

function liveRow(id: string, isMembersOnly?: true): StreamCardRow {
  return {
    ...tsuna,
    id,
    platformVideoId: `${id}-video`,
    title: `Live ${id}`,
    status: 'live',
    scheduledStartAt: null,
    actualStartAt: new Date('2026-09-12T06:00:00Z'),
    ...(isMembersOnly ? { isMembersOnly } : {}),
  };
}

const LIVE_SNAPSHOT_AT_MS = Date.parse('2026-09-12T06:30:00Z');

/**
 * A row the D1 live arm returns before it is on air: status 'scheduled',
 * starting `startsInMin` minutes after the snapshot (negative = overdue, the
 * 'waiting' state). The live arm admits these from 90 min back to 5 min ahead.
 */
function soonRow(id: string, isMembersOnly?: true, startsInMin = 3): StreamCardRow {
  return {
    ...tsuna,
    id,
    platformVideoId: `${id}-video`,
    title: `Soon ${id}`,
    status: 'scheduled',
    scheduledStartAt: new Date(LIVE_SNAPSHOT_AT_MS + startsInMin * 60_000),
    actualStartAt: null,
    ...(isMembersOnly ? { isMembersOnly } : {}),
  };
}

/** The live panel's parts: the hero (when any) and the live grid. */
async function livePanelParts(snapshot: { live: StreamCardRow[]; recent?: StreamCardRow[] }) {
  // No upcoming rows, so the live panel is not merged with the schedule.
  reads.snapshot.mockResolvedValue({ snapshotAtMs: LIVE_SNAPSHOT_AT_MS, live: snapshot.live, upcoming: [], recent: snapshot.recent ?? [] });
  const rendered = await renderFeed({ locale: 'ja', branch: null, game: null });
  const categories = rendered.props.children as unknown as ReactElement<{ panels: { live: ReactElement<{ children: ReactNode }> } }>;
  return Children.toArray(categories.props.panels.live.props.children) as Part[];
}

async function renderLivePanel(live: StreamCardRow[]) {
  const parts = await livePanelParts({ live });
  const hero = parts.find((part) => part.type === 'ConsoleHero');
  const grid = parts.find((part) => part.type === 'ConsoleGrid')!;
  return {
    hero: hero?.props.stream as HeroRow | undefined,
    rows: grid.props.rows as HeroRow[],
    mobileLeadRow: grid.props.mobileLeadRow as HeroRow | null,
  };
}

describe('home hero and members-only lives', () => {
  it('leads with the first live stream that is not members-only and keeps the rest in order', async () => {
    const { hero, rows, mobileLeadRow } = await renderLivePanel([liveRow('a', true), liveRow('b'), liveRow('c'), liveRow('d', true)]);
    expect(hero?.id).toBe('b');
    expect(hero).not.toHaveProperty('isMembersOnly');
    // Only the hero leaves the grid; the members-only lives stay in it, tagged.
    expect(rows.map((r) => r.id)).toEqual(['a', 'c', 'd']);
    expect(rows.map((r) => r.isMembersOnly === true)).toEqual([true, false, true]);
    // Phones show the same stream the hero shows.
    expect(mobileLeadRow).toBe(hero);
  });

  it('falls back to the first live stream when every live stream is members-only', async () => {
    const { hero, rows, mobileLeadRow } = await renderLivePanel([liveRow('a', true), liveRow('b', true)]);
    expect(hero?.id).toBe('a');
    expect(hero?.isMembersOnly).toBe(true);
    expect(rows.map((r) => r.id)).toEqual(['b']);
    expect(mobileLeadRow).toBe(hero);
  });

  it('keeps the first live stream as the hero when nothing is members-only, with no flag key on the rows', async () => {
    const { hero, rows, mobileLeadRow } = await renderLivePanel([liveRow('a'), liveRow('b')]);
    expect(hero?.id).toBe('a');
    expect(rows.map((r) => r.id)).toEqual(['b']);
    expect(mobileLeadRow).toBe(hero);
    for (const row of [hero!, ...rows]) expect(row).not.toHaveProperty('isMembersOnly');
  });

  // The live bucket also holds scheduled rows near their start, after every
  // on-air row (D1 sorts status='live' first). Rows below are in that order.
  it('keeps the on-air members-only live as the hero over a public stream that has not started', async () => {
    const { hero, rows, mobileLeadRow } = await renderLivePanel([liveRow('m', true), soonRow('p')]);
    expect(hero?.id).toBe('m');
    expect(hero?.isMembersOnly).toBe(true);
    expect(rows.map((r) => r.id)).toEqual(['p']);
    expect(mobileLeadRow).toBe(hero);
  });

  it('keeps the on-air members-only live as the hero over a public stream that is overdue', async () => {
    const { hero, rows, mobileLeadRow } = await renderLivePanel([liveRow('m', true), soonRow('p', undefined, -30)]);
    expect(hero?.id).toBe('m');
    expect(rows.map((r) => r.id)).toEqual(['p']);
    expect(mobileLeadRow).toBe(hero);
  });

  it('a public live still beats a members-only live and a starting-soon row', async () => {
    const { hero, rows, mobileLeadRow } = await renderLivePanel([liveRow('m', true), liveRow('q'), soonRow('p')]);
    expect(hero?.id).toBe('q');
    expect(rows.map((r) => r.id)).toEqual(['m', 'p']);
    expect(mobileLeadRow).toBe(hero);
  });

  it('with nothing on air, the starting-soon fallback remains and prefers a non-members row', async () => {
    const mixed = await renderLivePanel([soonRow('ms', true), soonRow('p')]);
    expect(mixed.hero?.id).toBe('p');
    expect(mixed.rows.map((r) => r.id)).toEqual(['ms']);
    expect(mixed.mobileLeadRow).toBe(mixed.hero);

    // The hero that existed before members-only tags: a lone scheduled row.
    const alone = await renderLivePanel([soonRow('p')]);
    expect(alone.hero?.id).toBe('p');
    expect(alone.rows).toEqual([]);
    expect(alone.mobileLeadRow).toBe(alone.hero);
  });

  it('renders no hero and an empty live grid when nothing is live', async () => {
    const parts = await livePanelParts({ live: [], recent: [{ ...tsuna, status: 'ended' }] });
    expect(parts.some((part) => part.type === 'ConsoleHero')).toBe(false);
    const grid = parts.find((part) => part.type === 'ConsoleGrid')!;
    expect(grid.props.rows).toEqual([]);
    expect(grid.props.mobileLeadRow).toBeNull();
  });
});
