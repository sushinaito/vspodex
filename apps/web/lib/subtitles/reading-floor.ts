/**
 * Display-time extension pass for subtitle cues.
 *
 * Cue timings come straight from ASR (see scripts/subtitle-backfill.mjs),
 * whose end stamps reflect *speaking* time — and often cut out before the
 * voice actually finishes (trailing particles, VAD clipping). Two rules
 * extend each cue's end into the silence that follows it, applied to the
 * published tracks at load time so the stored cues stay raw:
 *
 * 1. Gap bridge: a gap to the next cue shorter than GAP_FILL_MAX_MS is
 *    filled entirely — the cue stays up until the next one starts. Short
 *    gaps are almost never real silence, just the ASR ending early.
 * 2. Reading floor: ~9 zh characters/second (the conventional Chinese
 *    subtitle reading rate) with a 1.5s minimum, so a fast-spoken long
 *    line stays legible even before a long gap (or as the final cue).
 *
 * A cue can only grow, never past the next cue's start, and never shrink
 * below its original end.
 *
 * Live lines pass `bridgeGaps: false`: the next line is only known when it
 * arrives, so a bridge would stretch a line that has already left the screen
 * and it would pop back. The reading floor still applies.
 */

interface TimedCue {
  /** start, ms */
  s: number;
  /** end, ms */
  e: number;
  zh: string;
}

const MIN_CUE_MS = 1_500;
/** ≈9 characters/second. */
const READ_MS_PER_CHAR = 110;
/** Gaps shorter than this are bridged entirely; longer ones are real pauses. */
const GAP_FILL_MAX_MS = 15_000;

export function applyReadingFloor<C extends TimedCue>(cues: C[], { bridgeGaps = true }: { bridgeGaps?: boolean } = {}): C[] {
  return cues.map((c, k) => {
    const floor = c.s + Math.max(MIN_CUE_MS, c.zh.length * READ_MS_PER_CHAR);
    const next = cues[k + 1];
    const bridge = bridgeGaps && next && next.s - c.e < GAP_FILL_MAX_MS ? next.s : 0;
    const wanted = Math.max(c.e, floor, bridge);
    const e = next ? Math.min(next.s, wanted) : wanted;
    return e > c.e ? { ...c, e } : c;
  });
}
