import { describe, expect, it } from 'vitest';
import type { HostTokens } from '../link-reverse-mentions';
import {
  clipFeedKey,
  clipFeedMemoryEnabled,
  clipIngestMemoryFor,
  createClipIngestMemory,
  rosterRevision,
  youtubeLinkSnapshot,
} from './ingest-memory';

const H = 3_600_000;
const T0 = Date.parse('2026-10-02T00:00:00Z');
const entry = (n: number, over: Record<string, unknown> = {}) => ({
  videoId: `clip${String(n).padStart(7, '0')}`,
  title: `切り抜き ${n}`,
  description: 'ぶいすぽっ！許諾番号：12712\n元配信 https://www.youtube.com/watch?v=source00123',
  thumbnailUrl: null,
  publishedAt: '2026-10-01T00:00:00Z',
  ...over,
});
const keyInput = (over: Record<string, unknown> = {}) => ({
  linkRevision: 'links-1',
  rosterRevision: 'roster-1',
  language: 'ja' as const,
  languageSource: 'model' as const,
  entries: [entry(1), entry(2)],
  ...over,
});
const tokens = (channelId: string, chipTokens: string[]): HostTokens => ({ channelId, slug: channelId, displayName: channelId, chipTokens });

describe('feed key', () => {
  it('is stable for the same input and a fixed-length digest', () => {
    expect(clipFeedKey(keyInput())).toBe(clipFeedKey(keyInput()));
    expect(clipFeedKey(keyInput())).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with every input that can change the pass', () => {
    const base = clipFeedKey(keyInput());
    const variants = [
      keyInput({ linkRevision: 'links-2' }),
      keyInput({ rosterRevision: 'roster-2' }),
      keyInput({ language: 'zh-Hant' }),
      keyInput({ languageSource: 'manual' }),
      keyInput({ entries: [entry(1)] }),
      keyInput({ entries: [entry(2), entry(1)] }),
      keyInput({ entries: [entry(1, { title: 'edited' }), entry(2)] }),
      keyInput({ entries: [entry(1, { description: 'edited' }), entry(2)] }),
      keyInput({ entries: [entry(1, { isShortLink: true }), entry(2)] }),
      keyInput({ entries: [entry(1, { publishedAt: '2026-10-01T00:00:01Z' }), entry(2)] }),
    ];
    for (const variant of variants) expect(clipFeedKey(variant)).not.toBe(base);
  });

  it('ignores the thumbnail, which only an insert uses', () => {
    expect(clipFeedKey(keyInput({ entries: [entry(1, { thumbnailUrl: 'https://i.ytimg.com/x.jpg' }), entry(2)] })))
      .toBe(clipFeedKey(keyInput()));
  });
});

describe('revisions', () => {
  it('link revision is order-insensitive and changes with any pair', () => {
    const rows = [
      { platformChannelId: 'UCa', channelId: 'c1' },
      { platformChannelId: 'UCb', channelId: 'c2' },
    ];
    const a = youtubeLinkSnapshot(rows)!;
    const b = youtubeLinkSnapshot([...rows].reverse())!;
    expect(a.revision).toBe(b.revision);
    expect(a.map.get('UCb')).toBe('c2');
    expect(youtubeLinkSnapshot([rows[0]!, { platformChannelId: 'UCb', channelId: 'c3' }])!.revision).not.toBe(a.revision);
    expect(youtubeLinkSnapshot([rows[0]!])!.revision).not.toBe(a.revision);
    expect(youtubeLinkSnapshot([])!.revision).toMatch(/^[0-9a-f]{64}$/);
  });

  it('link snapshot refuses more than 2,000 rows or 256 KiB', () => {
    const many = (n: number, width = 24) => Array.from({ length: n }, (_, i) => ({
      platformChannelId: 'UC' + String(i).padStart(width - 2, '0'), channelId: '00000000-0000-4000-8000-' + String(i).padStart(12, '0'),
    }));
    expect(youtubeLinkSnapshot(many(2_000))).not.toBeNull();
    expect(youtubeLinkSnapshot(many(2_001))).toBeNull();
    expect(youtubeLinkSnapshot(many(1_000, 300))).toBeNull();
  });

  it('roster revision is order-insensitive across aliases, channels and their tokens', () => {
    const a = rosterRevision(['夢野あかり', 'Akari'], [tokens('c1', ['あかり', 'akari']), tokens('c2', ['ひなの'])]);
    const b = rosterRevision(['Akari', '夢野あかり'], [tokens('c2', ['ひなの']), tokens('c1', ['akari', 'あかり'])]);
    expect(a).toBe(b);
    expect(rosterRevision(['Akari'], [tokens('c1', ['あかり', 'akari']), tokens('c2', ['ひなの'])])).not.toBe(a);
    expect(rosterRevision(['夢野あかり', 'Akari'], [tokens('c1', ['あかり']), tokens('c2', ['ひなの'])])).not.toBe(a);
  });
});

describe('settled records', () => {
  it('match only the recorded key of the same channel, for 24 hours', () => {
    const memory = createClipIngestMemory();
    memory.recordSettled('ch1', 'k1', { twitchMiss: false }, T0);
    expect(memory.isSettled('ch1', 'k1', T0)).toBe(true);
    expect(memory.isSettled('ch1', 'k2', T0)).toBe(false);
    expect(memory.isSettled('ch2', 'k1', T0)).toBe(false);
    expect(memory.isSettled('ch1', 'k1', T0 + 24 * H - 1)).toBe(true);
    expect(memory.isSettled('ch1', 'k1', T0 + 24 * H)).toBe(false);
  });

  it('live only 2 hours after a pass with a Twitch-source miss', () => {
    const memory = createClipIngestMemory();
    memory.recordSettled('ch1', 'k1', { twitchMiss: true }, T0);
    expect(memory.isSettled('ch1', 'k1', T0 + 2 * H - 1)).toBe(true);
    expect(memory.isSettled('ch1', 'k1', T0 + 2 * H)).toBe(false);
  });

  // Coordinator decision 2026-10-02: a source with no item may become available,
  // and the memory-off path rechecks it every 30 min, so it gets the short lifetime.
  it('live only 2 hours after a pass with a source YouTube returned no item for', () => {
    const memory = createClipIngestMemory();
    memory.recordSettled('ch1', 'k1', { twitchMiss: false, noItem: true }, T0);
    expect(memory.isSettled('ch1', 'k1', T0 + 2 * H - 1)).toBe(true);
    expect(memory.isSettled('ch1', 'k1', T0 + 2 * H)).toBe(false);
  });

  it('a hit does not extend the lifetime', () => {
    const memory = createClipIngestMemory();
    memory.recordSettled('ch1', 'k1', { twitchMiss: false }, T0);
    expect(memory.isSettled('ch1', 'k1', T0 + 23 * H)).toBe(true);
    expect(memory.isSettled('ch1', 'k1', T0 + 24 * H)).toBe(false);
  });

  // Review round 1, finding 2: a pass that used a remembered verdict settled
  // for a fresh 24 h, so the negative evidence lived up to ~48 h.
  it('never outlive the earliest verdict their pass used', () => {
    const memory = createClipIngestMemory();
    memory.recordVerdict('source00123', 'links-1', 'UCother', T0); // hour 0
    memory.recordSettled('ch1', 'k1', { twitchMiss: false, verdictsExpireAt: T0 + 24 * H }, T0 + 23 * H); // hour 23
    expect(memory.isSettled('ch1', 'k1', T0 + 24 * H - 1)).toBe(true);
    expect(memory.hasVerdict('source00123', 'links-1', T0 + 25 * H)).toBe(false);
    expect(memory.isSettled('ch1', 'k1', T0 + 24 * H)).toBe(false);
    expect(memory.isSettled('ch1', 'k1', T0 + 25 * H)).toBe(false); // hour 25: the pass runs again
    // A later verdict expiry never extends the record's own lifetime.
    memory.recordSettled('ch2', 'k1', { twitchMiss: false, verdictsExpireAt: T0 + 30 * H }, T0);
    expect(memory.isSettled('ch2', 'k1', T0 + 24 * H)).toBe(false);
    memory.recordSettled('ch3', 'k1', { twitchMiss: true, verdictsExpireAt: T0 + 30 * H }, T0);
    expect(memory.isSettled('ch3', 'k1', T0 + 2 * H)).toBe(false);
  });

  it('keep the four most recent keys per channel', () => {
    const memory = createClipIngestMemory();
    for (let n = 1; n <= 5; n++) memory.recordSettled('ch1', `k${n}`, { twitchMiss: false }, T0 + n);
    expect(memory.isSettled('ch1', 'k1', T0 + 10)).toBe(false);
    for (let n = 2; n <= 5; n++) expect(memory.isSettled('ch1', `k${n}`, T0 + 10)).toBe(true);
    // Re-recording a key refreshes it rather than adding a fifth entry.
    memory.recordSettled('ch1', 'k2', { twitchMiss: false }, T0 + 20);
    memory.recordSettled('ch1', 'k6', { twitchMiss: false }, T0 + 21);
    expect(memory.isSettled('ch1', 'k2', T0 + 30)).toBe(true);
    expect(memory.isSettled('ch1', 'k3', T0 + 30)).toBe(false);
  });

  it('hold at most 2,000 channels, evicting the oldest', () => {
    const memory = createClipIngestMemory();
    for (let n = 0; n <= 2_000; n++) memory.recordSettled(`ch${n}`, 'k', { twitchMiss: false }, T0 + n);
    expect(memory.size.channels).toBe(2_000);
    expect(memory.isSettled('ch0', 'k', T0 + 3_000)).toBe(false);
    expect(memory.isSettled('ch1', 'k', T0 + 3_000)).toBe(true);
    expect(memory.isSettled('ch2000', 'k', T0 + 3_000)).toBe(true);
  });
});

describe('source verdicts', () => {
  it('are valid only for the same link revision and for 24 hours', () => {
    const memory = createClipIngestMemory();
    memory.recordVerdict('source00123', 'links-1', 'UCother', T0);
    expect(memory.hasVerdict('source00123', 'links-1', T0)).toBe(true);
    expect(memory.hasVerdict('source00123', 'links-2', T0)).toBe(false);
    expect(memory.hasVerdict('other000000', 'links-1', T0)).toBe(false);
    expect(memory.hasVerdict('source00123', 'links-1', T0 + 24 * H - 1)).toBe(true);
    expect(memory.hasVerdict('source00123', 'links-1', T0 + 24 * H)).toBe(false);
  });

  // Review round 2: a verdict validated against a stale link revision let a
  // clip be stored with title-only attribution after its owner was linked.
  // The owner is kept so ingest can look it up again before storing a clip.
  it('keep the YouTube owner they were recorded for, and a forgotten verdict is gone', () => {
    const memory = createClipIngestMemory();
    memory.recordVerdict('source00123', 'links-1', 'UCother', T0);
    expect(memory.verdict('source00123', 'links-1', T0)).toEqual({ expiresAt: T0 + 24 * H, ownerChannelId: 'UCother' });
    expect(memory.verdict('source00123', 'links-2', T0)).toBeUndefined();
    expect(memory.verdict('source00123', 'links-1', T0 + 24 * H)).toBeUndefined();
    memory.forgetVerdict('source00123');
    expect(memory.verdict('source00123', 'links-1', T0)).toBeUndefined();
    expect(memory.hasVerdict('source00123', 'links-1', T0)).toBe(false);
    expect(memory.size.verdicts).toBe(0);
    memory.forgetVerdict('never000000'); // forgetting an unknown source is a no-op
    expect(memory.size.verdicts).toBe(0);
  });

  it('hold at most 20,000 entries, evicting the oldest first', () => {
    const memory = createClipIngestMemory();
    for (let n = 0; n <= 20_000; n++) memory.recordVerdict(`v${n}`, 'links-1', 'UCother', T0 + n);
    expect(memory.size.verdicts).toBe(20_000);
    expect(memory.hasVerdict('v0', 'links-1', T0 + 30_000)).toBe(false);
    expect(memory.hasVerdict('v1', 'links-1', T0 + 30_000)).toBe(true);
  });
});

describe('ownership and the off switch', () => {
  it('one memory per store and one for the PostgreSQL process, never shared', () => {
    const a = {}, b = {};
    expect(clipIngestMemoryFor(a)).toBe(clipIngestMemoryFor(a));
    expect(clipIngestMemoryFor(a)).not.toBe(clipIngestMemoryFor(b));
    expect(clipIngestMemoryFor()).toBe(clipIngestMemoryFor());
    expect(clipIngestMemoryFor()).not.toBe(clipIngestMemoryFor(a));
  });

  it('CLIP_FEED_MEMORY=off disables it; anything else leaves it on', () => {
    expect(clipFeedMemoryEnabled(undefined)).toBe(true);
    expect(clipFeedMemoryEnabled('')).toBe(true);
    expect(clipFeedMemoryEnabled('on')).toBe(true);
    expect(clipFeedMemoryEnabled('off')).toBe(false);
    expect(clipFeedMemoryEnabled(' OFF ')).toBe(false);
  });
});
