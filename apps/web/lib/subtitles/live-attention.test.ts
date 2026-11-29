import { describe, expect, it } from 'vitest';
import { LIVE_HIDDEN_GRACE_MS, LIVE_PAUSE_GRACE_MS, LiveAttentionTracker } from './live-attention';

// Failure modes: a page whose player was never started, was paused and left, or sits in a
// background tab keeps its socket open, so the hub keeps a paid run going for nobody; a short
// pause or a quick look at another tab tears the feed down; a player whose clock is not known
// yet, or a seek, is misread.
describe('LiveAttentionTracker', () => {
  const visible = true;
  const hidden = false;

  it('is unstarted until the player clock moves, then watching', () => {
    const a = new LiveAttentionTracker();
    expect(a.sample(null, visible, 0)).toBe('unstarted');
    expect(a.sample(0, visible, 250)).toBe('unstarted');
    expect(a.sample(0, visible, 500)).toBe('unstarted');
    // The first reading has nothing to compare with; the second differs.
    expect(a.sample(12.25, visible, 750)).toBe('watching');
    expect(a.sample(12.5, visible, 1000)).toBe('watching');
  });

  it('stays unstarted for as long as the player never plays, however long that is', () => {
    const a = new LiveAttentionTracker();
    a.sample(0, visible, 0);
    expect(a.sample(0, visible, 10 * LIVE_PAUSE_GRACE_MS)).toBe('unstarted');
  });

  it('a short pause changes nothing; a pause longer than the grace is paused; playing again is watching', () => {
    const a = new LiveAttentionTracker();
    a.sample(1, visible, 0);
    a.sample(2, visible, 1000); // last movement at 1000
    expect(a.sample(2, visible, 1000 + LIVE_PAUSE_GRACE_MS)).toBe('watching');
    expect(a.sample(2, visible, 1001 + LIVE_PAUSE_GRACE_MS)).toBe('paused');
    expect(a.sample(2, visible, 1000 + 5 * LIVE_PAUSE_GRACE_MS)).toBe('paused');
    expect(a.sample(2.3, visible, 1250 + 5 * LIVE_PAUSE_GRACE_MS)).toBe('watching');
  });

  it('a seek counts as movement, backwards too', () => {
    const a = new LiveAttentionTracker();
    a.sample(100, visible, 0);
    a.sample(101, visible, 1000);
    const later = 1000 + 2 * LIVE_PAUSE_GRACE_MS;
    expect(a.sample(101, visible, later)).toBe('paused');
    expect(a.sample(40, visible, later + 250)).toBe('watching');
  });

  it('a clock that is unknown for a moment does not count as a pause or as movement', () => {
    const a = new LiveAttentionTracker();
    a.sample(5, visible, 0);
    a.sample(6, visible, 1000);
    expect(a.sample(null, visible, 2000)).toBe('watching');
    // Still the same reading as before the gap: no movement.
    expect(a.sample(6, visible, 1001 + LIVE_PAUSE_GRACE_MS)).toBe('paused');
  });

  it('a tab hidden for longer than the grace is hidden even while it plays; showing it again is watching at once', () => {
    const a = new LiveAttentionTracker();
    a.sample(1, visible, 0);
    a.sample(2, visible, 1000); // last seen visible at 1000
    let now = 1000;
    let t = 2;
    const step = (v: boolean, ms: number) => { now += ms; t += ms / 1000; return a.sample(t, v, now); };
    expect(step(hidden, LIVE_HIDDEN_GRACE_MS)).toBe('watching');
    expect(step(hidden, 1)).toBe('hidden');
    expect(step(hidden, 10 * LIVE_HIDDEN_GRACE_MS)).toBe('hidden');
    expect(step(visible, 1000)).toBe('watching');
  });

  it('a page opened in a background tab is hidden once it plays, not watching', () => {
    const a = new LiveAttentionTracker();
    a.sample(1, hidden, 0);
    expect(a.sample(2, hidden, 1000)).toBe('hidden');
    expect(a.sample(3, visible, 2000)).toBe('watching');
  });

  it('paused wins over hidden: the page says why nothing is coming when the viewer returns to a paused player', () => {
    const a = new LiveAttentionTracker();
    a.sample(1, visible, 0);
    a.sample(2, visible, 1000);
    expect(a.sample(2, hidden, 1000 + 3 * LIVE_PAUSE_GRACE_MS)).toBe('paused');
    expect(a.sample(2, visible, 2000 + 3 * LIVE_PAUSE_GRACE_MS)).toBe('paused');
  });

  it('a wall clock that jumps backwards does not end the feed', () => {
    const a = new LiveAttentionTracker();
    a.sample(1, visible, 1_000_000);
    a.sample(2, visible, 1_001_000);
    expect(a.sample(2, visible, 500)).toBe('watching');
  });

  // The rail feeds a monotonic clock; the tracker must still be right if a caller's clock is set back.
  it('a clock set back does not revive a paused viewer, and stays paused afterwards', () => {
    const a = new LiveAttentionTracker();
    a.sample(1, visible, 1_000_000);
    a.sample(2, visible, 1_001_000);
    expect(a.sample(2, visible, 1_121_001)).toBe('paused');
    expect(a.sample(2, visible, 500)).toBe('paused');
    expect(a.sample(2, visible, 120_501)).toBe('paused');
    expect(a.sample(2.5, visible, 120_751)).toBe('watching');
  });

  it('a clock set back does not revive a hidden viewer', () => {
    const a = new LiveAttentionTracker();
    a.sample(1, visible, 1_000_000);
    a.sample(2, visible, 1_001_000);
    expect(a.sample(3, hidden, 1_001_000 + LIVE_HIDDEN_GRACE_MS + 1)).toBe('hidden');
    expect(a.sample(4, hidden, 500)).toBe('hidden');
    expect(a.sample(5, hidden, 60_000)).toBe('hidden');
    expect(a.sample(6, visible, 60_250)).toBe('watching');
  });

  it('a clock set back during the grace keeps the time already spent: the grace ends when the rest of it has passed', () => {
    const a = new LiveAttentionTracker();
    a.sample(1, visible, 1_000_000);
    a.sample(2, visible, 1_001_000); // last movement
    expect(a.sample(2, visible, 1_061_000)).toBe('watching'); // 60 s into the grace
    expect(a.sample(2, visible, 500)).toBe('watching'); // the clock is set back
    expect(a.sample(2, visible, 500 + LIVE_PAUSE_GRACE_MS - 60_000)).toBe('watching'); // the other 60 s
    expect(a.sample(2, visible, 501 + LIVE_PAUSE_GRACE_MS - 60_000)).toBe('paused');
  });

  it('reset() forgets everything: the viewer has to be seen playing again', () => {
    const a = new LiveAttentionTracker();
    a.sample(1, visible, 0);
    expect(a.sample(2, visible, 250)).toBe('watching');
    a.reset();
    expect(a.sample(2, visible, 500)).toBe('unstarted');
    expect(a.sample(2, visible, 750)).toBe('unstarted');
    expect(a.sample(2.3, visible, 1000)).toBe('watching');
  });
});
