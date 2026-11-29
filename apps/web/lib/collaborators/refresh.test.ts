import { describe, expect, it } from 'vitest';
import {
  collabSnapshotSchema,
  refreshedChips,
  type CollabSnapshot,
} from './refresh';
import { reserveCollabPoll } from './poll-budget';
import type { StreamCollaboratorRow } from './types';
const chip: StreamCollaboratorRow = {
  rawName: 'A',
  reviewStatus: 'approved',
  channel: {
    id: '11111111-1111-4111-8111-111111111111',
    slug: 'a',
    displayName: 'A',
    avatarUrl: null,
  },
  external: null,
  relatedStream: null,
};
const snapshot: CollabSnapshot = {
  streamId: '22222222-2222-4222-8222-222222222222',
  status: 'live',
  isClassified: false,
  chips: [],
  live: [],
  external: [],
};

describe('collaborator refresh contract', () => {
  it('retains only inferred initial chips before classification, then retires them', () => {
    const inferred = { ...chip, inferred: true };
    expect(refreshedChips([inferred], snapshot)).toEqual([inferred]);
    expect(refreshedChips([chip], snapshot)).toEqual([]);
    expect(
      refreshedChips([inferred], { ...snapshot, isClassified: true }),
    ).toEqual([]);
    expect(refreshedChips([inferred], { ...snapshot, chips: [chip] })).toEqual([
      chip,
    ]);
  });
  it('rejects oversized and malformed snapshots', () => {
    expect(collabSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(
      collabSnapshotSchema.safeParse({
        ...snapshot,
        chips: Array(25).fill(chip),
      }).success,
    ).toBe(false);
    expect(
      collabSnapshotSchema.safeParse({ ...snapshot, streamId: 'not-an-id' })
        .success,
    ).toBe(false);
    expect(
      collabSnapshotSchema.safeParse({
        ...snapshot,
        chips: [{ ...chip, rawName: 'x'.repeat(513) }],
      }).success,
    ).toBe(false);
  });
  it('preserves a per-tab daily budget across callers, with a bounded storage-failure fallback', () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
    };
    for (let i = 0; i < 720; i++)
      expect(reserveCollabPoll(storage, 0)).toBe(true);
    expect(reserveCollabPoll(storage, 0)).toBe(false);
    expect(reserveCollabPoll(null, 0)).toBe(false);
    expect(reserveCollabPoll(storage, 86_400_000)).toBe(true);
  });
});
