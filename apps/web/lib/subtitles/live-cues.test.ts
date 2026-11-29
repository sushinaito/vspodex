import { describe, it, expect } from 'vitest';
import { applyReadingFloor } from './reading-floor';
import {
  liveDisplayCues,
  LIVE_CUE_CAP,
  LIVE_GIVE_UP_MS,
  LIVE_STALE_MS,
  LIVE_TEXT_MAX,
  liveReconnectDelay,
  liveRetryFor,
  liveStateForClose,
  mergeLiveCue,
  parseLiveCueMessage,
  parseLiveState,
  type LiveCue,
} from './live-cues';

// Failure modes these guard (live subtitles, fed by the hub's viewer socket):
// - a malformed or hostile message renders, or throws inside the socket handler;
// - the zh line of a cue arrives after its JA-only line and shows up as a second, overlapping cue;
// - a JA-only line arriving late (after a reconnect) wipes the translation already shown;
// - overlapping cues break the rail's binary search (it assumes sorted, non-overlapping cues);
// - a long stream grows the cue list without bound;
// - a tab left open after the feed stops retries forever;
// - the player sits at the live edge, so every line arrives after it was spoken and never matches the playhead;
// - a burst of lines squeezes some to a window the 4 Hz poll never sees (review round 1, finding 1);
// - a late, previously unseen older line moves lines already shown back under the playhead (finding 2);
// - one distant slot (a future-dated frame, or a later line arriving first while the player is behind)
//   captures every line after it, and the cap never evicts it (review round 2).

const msg = (o: unknown) => JSON.stringify(o);

describe('parseLiveCueMessage', () => {
  it('reads a translated cue', () => {
    expect(parseLiveCueMessage(msg({ type: 'cue', seq: 3, s: 1000, e: 2500, ja: 'こんにちは', zh: '你好', sentAt: 1 }))).toEqual({
      s: 1000,
      e: 2500,
      ja: 'こんにちは',
      zh: '你好',
    });
  });

  it('reads a JA-only cue with an empty translation', () => {
    expect(parseLiveCueMessage(msg({ type: 'cue-ja', seq: 3, s: 1000, e: 2500, ja: 'こんにちは' }))).toEqual({
      s: 1000,
      e: 2500,
      ja: 'こんにちは',
      zh: '',
    });
  });

  it('rounds fractional times', () => {
    expect(parseLiveCueMessage(msg({ type: 'cue', s: 1000.4, e: 2500.6, ja: 'a', zh: 'b' }))).toMatchObject({ s: 1000, e: 2501 });
  });

  it('ignores other socket messages', () => {
    for (const type of ['hello', 'meta', 'clock', 'partial', 'end']) {
      expect(parseLiveCueMessage(msg({ type, s: 1000, e: 2000, ja: 'a' }))).toBeNull();
    }
  });

  it('rejects malformed input without throwing', () => {
    expect(parseLiveCueMessage('not json')).toBeNull();
    expect(parseLiveCueMessage(msg(null))).toBeNull();
    expect(parseLiveCueMessage(msg([1, 2]))).toBeNull();
    expect(parseLiveCueMessage(42)).toBeNull();
    expect(parseLiveCueMessage(new ArrayBuffer(8))).toBeNull();
  });

  it('rejects impossible times', () => {
    const bad = [
      { s: Number.NaN, e: 1 },
      { s: '1000', e: 2000 },
      { s: 1000, e: 1000 },
      { s: 2000, e: 1000 },
      { s: -1, e: 1000 },
      { s: 0, e: 60_001 },
      { s: 1e13, e: 1e13 + 1000 },
    ];
    for (const t of bad) expect(parseLiveCueMessage(msg({ type: 'cue', ...t, ja: 'a', zh: 'b' }))).toBeNull();
  });

  it('rejects a cue with no text, or text that is not a string', () => {
    expect(parseLiveCueMessage(msg({ type: 'cue', s: 0, e: 1000, ja: '', zh: '' }))).toBeNull();
    expect(parseLiveCueMessage(msg({ type: 'cue', s: 0, e: 1000, ja: 7, zh: 'b' }))).toBeNull();
    expect(parseLiveCueMessage(msg({ type: 'cue', s: 0, e: 1000, ja: 'a', zh: { x: 1 } }))).toBeNull();
  });

  it('caps each line and ignores an oversized frame', () => {
    const long = 'あ'.repeat(LIVE_TEXT_MAX + 50);
    const cue = parseLiveCueMessage(msg({ type: 'cue', s: 0, e: 1000, ja: long, zh: long }));
    expect(cue?.ja.length).toBe(LIVE_TEXT_MAX);
    expect(cue?.zh.length).toBe(LIVE_TEXT_MAX);
    expect(parseLiveCueMessage(msg({ type: 'cue', s: 0, e: 1000, ja: 'a', zh: 'b', pad: 'x'.repeat(20_000) }))).toBeNull();
  });
});

const cue = (s: number, e: number, ja = `ja${s}`, zh = `zh${s}`): LiveCue => ({ s, e, ja, zh });
/** Speech fields only, for tests where the display slot is not the point. */
const speech = (cues: readonly LiveCue[]) => cues.map(({ s, e, ja, zh }) => ({ s, e, ja, zh }));
/** Merge lines in the order they arrive, each stamped with the player time it arrived at. */
const feed = (lines: Array<[LiveCue, number | undefined]>, start: LiveCue[] = []) =>
  lines.reduce((acc, [c, at]) => mergeLiveCue(acc, at == null ? c : { ...c, at }), start);
/** The rail's lookup: binary search for the shown cue containing t, as findCue in _subtitles.tsx. */
function lookup(cues: ReadonlyArray<{ s: number; e: number; ja: string }>, t: number) {
  let lo = 0;
  let hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cues[mid]!;
    if (t < c.s) hi = mid - 1;
    else if (t >= c.e) lo = mid + 1;
    else return c;
  }
  return null;
}

describe('mergeLiveCue', () => {
  it('inserts in start order', () => {
    let cues: LiveCue[] = [];
    cues = mergeLiveCue(cues, cue(5000, 6000));
    cues = mergeLiveCue(cues, cue(1000, 2000));
    cues = mergeLiveCue(cues, cue(3000, 4000));
    expect(cues.map((c) => c.s)).toEqual([1000, 3000, 5000]);
  });

  it('upgrades a JA-only cue in place when its translation arrives', () => {
    const ja = mergeLiveCue([], cue(1000, 2000, 'こんにちは', ''));
    const both = mergeLiveCue(ja, cue(1000, 2000, 'こんにちは', '你好'));
    expect(speech(both)).toEqual([cue(1000, 2000, 'こんにちは', '你好')]);
  });

  it('keeps the translation when a JA-only line for the same cue arrives later', () => {
    const both = mergeLiveCue([], cue(1000, 2000, 'こんにちは', '你好'));
    const after = mergeLiveCue(both, cue(1000, 2000, 'こんにちは', ''));
    expect(speech(after)).toEqual([cue(1000, 2000, 'こんにちは', '你好')]);
  });

  it('returns the same array when nothing changed, and never mutates its input', () => {
    const cues = Object.freeze(mergeLiveCue([], cue(1000, 2000))) as readonly LiveCue[];
    expect(mergeLiveCue(cues, cue(1000, 2000))).toBe(cues);
    const next = mergeLiveCue(cues, cue(3000, 4000));
    expect(next).not.toBe(cues);
    expect(cues).toHaveLength(1);
  });

  it('ends an earlier cue where an overlapping later one starts', () => {
    const cues = mergeLiveCue(mergeLiveCue([], cue(1000, 3000)), cue(2500, 4000));
    expect(speech(cues)).toEqual([cue(1000, 2500), cue(2500, 4000)]);
  });

  it('ends an inserted cue where the next one starts', () => {
    const cues = mergeLiveCue(mergeLiveCue([], cue(3000, 4000)), cue(1000, 3500));
    expect(speech(cues)).toEqual([cue(1000, 3000), cue(3000, 4000)]);
  });

  it('keeps every cue non-overlapping after many out-of-order merges', () => {
    let cues: LiveCue[] = [];
    const starts = [9, 2, 7, 4, 1, 8, 3, 6, 5, 0].map((n) => n * 1000);
    for (const s of starts) cues = mergeLiveCue(cues, cue(s, s + 1800));
    for (let k = 1; k < cues.length; k += 1) {
      expect(cues[k]!.s).toBeGreaterThan(cues[k - 1]!.s);
      expect(cues[k - 1]!.e).toBeLessThanOrEqual(cues[k]!.s);
      expect(cues[k - 1]!.e).toBeGreaterThan(cues[k - 1]!.s);
    }
  });

  it('drops the oldest cues beyond the cap', () => {
    let cues: LiveCue[] = [];
    for (let k = 0; k < 6; k += 1) cues = mergeLiveCue(cues, cue(k * 1000, k * 1000 + 500), 4);
    expect(cues.map((c) => c.s)).toEqual([2000, 3000, 4000, 5000]);
    expect(LIVE_CUE_CAP).toBeGreaterThanOrEqual(4000);
  });

  it('keeps the first arrival and display slot when the translation of the same cue arrives later', () => {
    const ja = feed([[cue(1000, 2000, 'こんにちは', ''), 7000]]);
    const both = feed([[cue(1000, 2000, 'こんにちは', '你好'), 8500]], ja);
    expect(both).toEqual([{ ...cue(1000, 2000, 'こんにちは', '你好'), at: 7000, ds: 7000 }]);
  });

  it('drops a previously unseen line that arrives more than 20 s after it was spoken', () => {
    expect(LIVE_STALE_MS).toBe(20_000);
    const cues = feed([[cue(5000, 7000), 8000]]);
    expect(feed([[cue(1000, 4000), 1000 + LIVE_STALE_MS + 1]], cues)).toBe(cues);
    expect(feed([[cue(1000, 4000), 1000 + LIVE_STALE_MS]], cues)).toHaveLength(2);
  });
});

describe('liveDisplayCues', () => {
  it('shows a line that arrived after it was spoken from its arrival, for as long as it was spoken', () => {
    expect(liveDisplayCues(feed([[cue(10_000, 13_000), 18_000]]))).toEqual([cue(18_000, 21_000, 'ja10000', 'zh10000')]);
  });

  it('keeps the spoken times of a line that arrived early (player behind the edge) or with no player time', () => {
    const shown = liveDisplayCues(feed([[cue(10_000, 13_000), 4_000], [cue(20_000, 22_000), undefined]]));
    expect(shown).toEqual([cue(10_000, 13_000), cue(20_000, 22_000)]);
  });

  it('shows lines in the order they arrived, at least 1.5 s apart, without overlaps', () => {
    const shown = liveDisplayCues(
      feed([
        [cue(5_000, 7_000), 8_000],
        [cue(1_000, 4_000), 9_000],
        [cue(8_000, 9_500), 9_200],
      ]),
    );
    expect(shown).toEqual([
      cue(8_000, 9_500, 'ja5000', 'zh5000'),
      cue(9_500, 11_000, 'ja1000', 'zh1000'),
      cue(11_000, 12_500, 'ja8000', 'zh8000'),
    ]);
  });

  it('merges a burst that cannot all get 1.5 s within 3 s of arrival, so the 4 Hz poll sees every line', () => {
    const shown = liveDisplayCues(
      feed([
        [cue(1_000, 1_200), 9_000],
        [cue(2_000, 2_200), 9_000],
        [cue(3_000, 3_200), 9_000],
        [cue(4_000, 4_200), 9_000],
      ]),
    );
    expect(shown.map((c) => c.s)).toEqual([9_000, 10_500, 12_000]);
    expect(shown[2]!.ja).toBe('ja3000 ja4000');
    expect(shown[2]!.zh).toBe('zh3000 zh4000');
    for (let k = 1; k < shown.length; k += 1) expect(shown[k - 1]!.e).toBeLessThanOrEqual(shown[k]!.s);
    // Through the rail: the reading floor, then a poll every 250 ms.
    const rail = applyReadingFloor(shown);
    const seen = new Set<string>();
    for (let t = 9_125; t < 16_000; t += 250) {
      const c = lookup(rail, t);
      if (c) seen.add(c.ja);
    }
    expect([...seen]).toEqual(['ja1000', 'ja2000', 'ja3000 ja4000']);
  });

  it('never moves lines already shown when a missed older line arrives later', () => {
    const before = feed([
      [cue(5_000, 7_000), 8_000],
      [cue(8_000, 9_500), 9_200],
    ]);
    const shownBefore = liveDisplayCues(before);
    const after = feed([[cue(1_000, 4_000), 20_000]], before);
    const shownAfter = liveDisplayCues(after);
    expect(shownAfter.slice(0, 2)).toEqual(shownBefore);
    expect(shownAfter[2]).toEqual(cue(20_000, 23_000, 'ja1000', 'zh1000'));
  });

  it('does not pull later lines into the slot of a future-dated line', () => {
    const shown = liveDisplayCues(
      feed([
        [cue(1e9, 1e9 + 1_000), 10_000],
        [cue(5_000, 7_000), 12_000],
        [cue(8_000, 9_000), 13_000],
      ]),
    );
    expect(shown.map((c) => c.s)).toEqual([12_000, 13_500, 1e9]);
    expect(lookup(applyReadingFloor(shown), 12_500)?.ja).toBe('ja5000');
  });

  it('keeps scheduling lines from their arrival after the cap evicts older lines around a future-dated one', () => {
    let cues = mergeLiveCue([], { ...cue(1e9, 1e9 + 1_000), at: 10_000 }, 3);
    for (let k = 0; k < 10; k += 1) {
      cues = mergeLiveCue(cues, { ...cue(5_000 + k * 3_000, 6_000 + k * 3_000), at: 8_000 + k * 3_000 }, 3);
    }
    expect(cues).toHaveLength(3);
    expect(liveDisplayCues(cues).map((c) => c.s)).toEqual([32_000, 35_000, 1e9]);
  });

  it('shows an earlier line at its spoken time when it arrives after a later one while the player is behind', () => {
    const shown = liveDisplayCues(
      feed([
        [cue(30_000, 31_000), 0],
        [cue(10_000, 12_000), 0],
      ]),
    );
    expect(shown).toEqual([cue(10_000, 12_000), cue(30_000, 31_000)]);
  });

  it('keeps a burst in its slots when the translations arrive', () => {
    const ja = feed([
      [cue(1_000, 1_200, 'a', ''), 9_000],
      [cue(2_000, 2_200, 'b', ''), 9_100],
    ]);
    const slots = liveDisplayCues(ja).map((c) => c.s);
    const both = feed(
      [
        [cue(1_000, 1_200, 'a', 'A'), 10_000],
        [cue(2_000, 2_200, 'b', 'B'), 10_100],
      ],
      ja,
    );
    expect(liveDisplayCues(both).map((c) => c.s)).toEqual(slots);
    expect(liveDisplayCues(both).map((c) => c.zh)).toEqual(['A', 'B']);
  });
});

describe('liveReconnectDelay', () => {
  it('backs off from 5 s to a 60 s ceiling', () => {
    expect(liveReconnectDelay(0, 0)).toBe(5_000);
    expect(liveReconnectDelay(1, 0)).toBe(10_000);
    expect(liveReconnectDelay(3, 0)).toBe(40_000);
    expect(liveReconnectDelay(4, 0)).toBe(60_000);
    expect(liveReconnectDelay(50, 0)).toBe(60_000);
  });

  it('gives up once the feed has been unavailable for 20 minutes, and never schedules past that', () => {
    expect(LIVE_GIVE_UP_MS).toBe(20 * 60_000);
    expect(liveReconnectDelay(10, LIVE_GIVE_UP_MS - 120_000)).toBe(60_000);
    expect(liveReconnectDelay(10, LIVE_GIVE_UP_MS - 1_000)).toBe(1_000);
    expect(liveReconnectDelay(10, LIVE_GIVE_UP_MS)).toBeNull();
  });
});

describe('hub states and what the page does after them', () => {
  it('reads a state frame and nothing else', () => {
    for (const s of ['starting', 'live', 'busy', 'unavailable', 'budget', 'ended', 'ineligible', 'off']) {
      expect(parseLiveState(msg({ type: 'state', state: s }))).toBe(s);
    }
    for (const bad of [msg({ type: 'state', state: 'on-fire' }), msg({ type: 'cue', state: 'live' }), msg({ type: 'state' }), 'x', 5, null, msg([1]), 'x'.repeat(9000)]) {
      expect(parseLiveState(bad)).toBeNull();
    }
  });

  it('maps the hub close codes to the same states', () => {
    expect(liveStateForClose(4402)).toBe('budget');
    expect(liveStateForClose(4403)).toBe('off');
    expect(liveStateForClose(4404)).toBe('ineligible');
    expect(liveStateForClose(4410)).toBe('ended');
    expect(liveStateForClose(4429)).toBe('busy');
    expect(liveStateForClose(4503)).toBe('unavailable');
    expect(liveStateForClose(1006)).toBeNull();
    expect(liveStateForClose(1000)).toBeNull();
  });

  it('stops for good on a final refusal, retries slowly on a temporary one, quickly on a plain drop', () => {
    for (const s of ['off', 'ineligible', 'ended', 'budget'] as const) expect(liveRetryFor(s)).toBe('stop');
    for (const s of ['busy', 'unavailable'] as const) expect(liveRetryFor(s)).toBe('slow');
    expect(liveRetryFor(null)).toBe('fast');
    // A run that was being served and then dropped is a plain drop.
    expect(liveRetryFor('live')).toBe('fast');
    expect(liveRetryFor('starting')).toBe('fast');
  });

  it('paces slow retries from 30 s to a 2-minute ceiling, inside the same 20-minute budget', () => {
    expect(liveReconnectDelay(0, 0, 'slow')).toBe(30_000);
    expect(liveReconnectDelay(1, 0, 'slow')).toBe(60_000);
    expect(liveReconnectDelay(2, 0, 'slow')).toBe(120_000);
    expect(liveReconnectDelay(9, 0, 'slow')).toBe(120_000);
    expect(liveReconnectDelay(3, LIVE_GIVE_UP_MS - 10_000, 'slow')).toBe(10_000);
    expect(liveReconnectDelay(3, LIVE_GIVE_UP_MS, 'slow')).toBeNull();
  });
});
