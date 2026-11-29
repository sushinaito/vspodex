import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('@tsukimi/db', async () => ({
  ...await vi.importActual<typeof import('@tsukimi/db')>('@tsukimi/db'),
  getDb: () => ({ execute }),
}));
vi.mock('@/lib/cache/public-read-cache', () => ({
  readPublicData: (_key: unknown, _args: unknown, read: () => unknown) => read(),
}));
vi.mock('@/lib/streams/collab', () => ({
  loadCollabLookup: async () => ({ channels: [] }),
  ORG_CHANNEL_SLUGS: [],
}));

import { SECONDARY_LIMIT } from '@/lib/multi-view';
import { extraCandidatesFromLiveCollaborators, getLiveCollaboratorStreams } from './multi-view-suggest';

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const dialect = new PgDialect();
const roster = (n: number) => ({
  streamId: id(n), channelId: id(n + 100), displayName: `Partner ${String(n).padStart(2, '0')}`,
  avatarUrl: null, startedAtEpoch: 100, sharesEvent: true, platform: 'youtube',
  platformVideoId: `video-${n}`, title: `Live ${n}`, thumbnailUrl: null,
  concurrentViewers: 1, channelSlug: `partner-${n}`, platformHandle: null,
});

function fixture(rosterCount: number, externalCount: number) {
  execute.mockResolvedValueOnce([{ id: id(0), channelId: id(100), title: 'Host', description: null, isClassified: true }]);
  execute.mockResolvedValueOnce(Array.from({ length: rosterCount }, (_, i) => ({ channelId: id(101 + i) })));
  if (rosterCount) execute.mockResolvedValueOnce(Array.from({ length: rosterCount }, (_, i) => roster(i + 1)));
  execute.mockResolvedValueOnce(Array.from({ length: externalCount }, (_, i) => ({
    streamId: id(200 + i), displayName: `External ${i}`, rawName: `External ${i}`, avatarUrl: null,
  })));
}

beforeEach(() => execute.mockReset());

describe('live collaborator suggestion budget', () => {
  it('includes eight live roster partners and seeds every player candidate', async () => {
    fixture(8, 0);
    const picks = await getLiveCollaboratorStreams(id(0));
    expect(picks.map(p => p.streamId)).toEqual(Array.from({ length: 8 }, (_, i) => id(i + 1)));
    expect(extraCandidatesFromLiveCollaborators(picks).map(p => p.id)).toEqual(picks.map(p => p.streamId));
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it('caps a larger roster at the same limit as the player', async () => {
    fixture(SECONDARY_LIMIT + 3, 0);
    expect(await getLiveCollaboratorStreams(id(0))).toHaveLength(SECONDARY_LIMIT);
  });

  it('fills remaining slots with externals without exceeding the combined budget', async () => {
    fixture(6, 8);
    const picks = await getLiveCollaboratorStreams(id(0));
    expect(picks).toHaveLength(SECONDARY_LIMIT);
    expect(picks.filter(p => p.kind === 'roster')).toHaveLength(6);
    expect(picks.filter(p => p.kind === 'external').map(p => p.streamId)).toEqual([id(200), id(201)]);
  });

  it('supports eight external partners and keeps the database result bounded', async () => {
    fixture(0, 8);
    const picks = await getLiveCollaboratorStreams(id(0));
    expect(picks).toHaveLength(8);
    const query = dialect.sqlToQuery(execute.mock.calls[2]![0] as SQL);
    expect(query.sql).toMatch(/LIMIT \$\d+/);
    expect(query.params.at(-1)).toBe(SECONDARY_LIMIT);
    expect(execute).toHaveBeenCalledTimes(3);
  });
});
