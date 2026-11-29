import { describe, it, expect } from 'vitest';
import { applyReadingFloor } from './reading-floor';

describe('applyReadingFloor', () => {
  it('bridges a short gap entirely — the cue holds until the next one starts', () => {
    // ASR cut the cue at 1200ms but the next starts 3s later: not real
    // silence, just an early end stamp. The cue stays up the whole gap.
    const cues = [
      { s: 0, e: 1200, zh: '一'.repeat(20) },
      { s: 4200, e: 8000, zh: '短' },
    ];
    const out = applyReadingFloor(cues);
    expect(out[0]!.e).toBe(4200);
    expect(out[1]).toBe(cues[1]);
  });

  it('bridges gaps just under 15s but not gaps at 15s or more', () => {
    const cues = [
      { s: 0, e: 1000, zh: '短' },
      { s: 15_999, e: 17_000, zh: '短' }, // gap 14 999ms → bridged
      { s: 32_000, e: 33_000, zh: '短' }, // gap 15 000ms → real pause
      { s: 50_000, e: 51_000, zh: '短' }, // gap 16 000ms → real pause
    ];
    const out = applyReadingFloor(cues);
    expect(out[0]!.e).toBe(15_999);
    expect(out[1]!.e).toBe(17_499); // 1.5s reading minimum only, no bridge
    expect(out[2]!.e).toBe(33_500); // 1.5s reading minimum only, no bridge
  });

  it('still applies the reading floor before a long gap', () => {
    // 20 chars → wants 2200ms; the 20s gap is a real pause, so the cue
    // grows to reading time, not to the next cue.
    const cues = [
      { s: 0, e: 1200, zh: '一'.repeat(20) },
      { s: 21_200, e: 23_000, zh: '短' },
    ];
    const out = applyReadingFloor(cues);
    expect(out[0]!.e).toBe(2200);
    expect(out[1]).toBe(cues[1]);
  });

  it('applies the 1.5s minimum to very short text', () => {
    const out = applyReadingFloor([{ s: 1000, e: 1400, zh: '嗯' }]);
    expect(out[0]!.e).toBe(2500);
  });

  it('never extends past the next cue start', () => {
    const cues = [
      { s: 0, e: 900, zh: '一'.repeat(30) }, // wants 3300ms
      { s: 1100, e: 2000, zh: '下一句' },
    ];
    const out = applyReadingFloor(cues);
    expect(out[0]!.e).toBe(1100);
  });

  it('leaves contiguous cues untouched (no shrinking)', () => {
    const cues = [
      { s: 0, e: 3000, zh: '短' }, // ASR end already past the floor
      { s: 3000, e: 6000, zh: '下一句' },
    ];
    const out = applyReadingFloor(cues);
    expect(out[0]).toBe(cues[0]);
    expect(out[1]).toBe(cues[1]);
  });

  it('extends the final cue by reading time only — no successor to bridge to', () => {
    const out = applyReadingFloor([{ s: 0, e: 1000, zh: '一'.repeat(40) }]);
    expect(out[0]!.e).toBe(4400);
  });

  it('live lines: no gap bridge, so a line that has left the screen never comes back when the next one arrives', () => {
    // The next line is only known once it arrives. Bridging would stretch the
    // previous line, already gone, up to the new one: it would pop back.
    const cues = [
      { s: 0, e: 1200, zh: '短' },
      { s: 6000, e: 7000, zh: '一'.repeat(20) },
      { s: 7500, e: 8000, zh: '短' },
    ];
    const out = applyReadingFloor(cues, { bridgeGaps: false });
    expect(out[0]!.e).toBe(1500); // the 1.5 s reading minimum only
    expect(out[1]!.e).toBe(7500); // the reading floor (2.2 s) still applies, up to the next line
    expect(out[2]!.e).toBe(9000);
    // The default (archive tracks) still bridges.
    expect(applyReadingFloor(cues)[0]!.e).toBe(6000);
  });
});
