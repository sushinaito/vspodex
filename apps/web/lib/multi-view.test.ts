import { describe, expect, it } from 'vitest';
import { SECONDARY_LIMIT, decodeMvParam, encodeMvParam, mergeSelection } from './multi-view';

const EV = '367a5c55-7729-4948-b0f2-0967cf44222a';
const A = '11111111-2222-3333-4444-555555555555';
const B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

describe('mv param codec', () => {
  it('round-trips a selection', () => {
    const link = {
      eventId: EV,
      items: [
        { kind: 'stream' as const, candidateId: A },
        { kind: 'chat' as const, candidateId: A },
        { kind: 'stream' as const, candidateId: B },
      ],
    };
    expect(decodeMvParam(encodeMvParam(link))).toEqual(link);
  });

  it('rejects malformed input instead of guessing', () => {
    expect(decodeMvParam(undefined)).toBeNull();
    expect(decodeMvParam('')).toBeNull();
    expect(decodeMvParam('not-a-uuid~s:' + A)).toBeNull();
    expect(decodeMvParam(`${EV}~x:${A}`)).toBeNull();
    expect(decodeMvParam(`${EV}~s:short`)).toBeNull();
    expect(decodeMvParam(`${EV}~`)).toBeNull();
    // One bad item poisons the whole param — a partial layout would look
    // like success while silently dropping what the sender picked.
    expect(decodeMvParam(`${EV}~s:${A},garbage`)).toBeNull();
  });

  it('dedupes repeated items and caps at the secondary limit', () => {
    const many = Array.from({ length: SECONDARY_LIMIT + 4 }, (_, i) => {
      const id = `${String(i).padStart(8, '0')}-0000-0000-0000-000000000000`;
      return `s:${id}`;
    }).join(',');
    const decoded = decodeMvParam(`${EV}~${many}`);
    expect(decoded?.items).toHaveLength(SECONDARY_LIMIT);
    const dup = decodeMvParam(`${EV}~s:${A},s:${A},c:${A}`);
    expect(dup?.items).toEqual([
      { kind: 'stream', candidateId: A },
      { kind: 'chat', candidateId: A },
    ]);
  });
});

const id = (i: number) => `${String(i).padStart(8, '0')}-0000-0000-0000-000000000000`;
const stream = (i: number) => ({ kind: 'stream' as const, candidateId: id(i) });

describe('mergeSelection', () => {
  it('keeps every tile when the combined selection is within budget', () => {
    const chosen = [stream(1), stream(2)];
    const pending = [stream(3)];
    expect(mergeSelection(chosen, pending)).toEqual([...chosen, ...pending]);
  });

  it('caps at the secondary limit when pending pushes it over', () => {
    // Regression: the picker enforces its budget against the tiles it can
    // see, and an unresolved selection is invisible to it. A full picker
    // (SECONDARY_LIMIT visible picks) plus one pending tile used to produce
    // SECONDARY_LIMIT + 1 secondaries — a tile count slotGridArea has no
    // geometry for.
    const chosen = Array.from({ length: SECONDARY_LIMIT }, (_, i) => stream(i));
    const pending = [stream(90), stream(91)];
    const merged = mergeSelection(chosen, pending);
    expect(merged).toHaveLength(SECONDARY_LIMIT);
    // The viewer's explicit picks are what survive the tie.
    expect(merged).toEqual(chosen);
  });

  it('never exceeds the limit from pending alone', () => {
    const pending = Array.from({ length: SECONDARY_LIMIT + 3 }, (_, i) => stream(i));
    expect(mergeSelection([], pending)).toHaveLength(SECONDARY_LIMIT);
  });

  it('dedupes by kind and candidate, not candidate alone', () => {
    const s = stream(1);
    const c = { kind: 'chat' as const, candidateId: id(1) };
    expect(mergeSelection([s, c], [s])).toEqual([s, c]);
  });
});
