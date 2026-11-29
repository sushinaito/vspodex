/**
 * Is anyone watching? Live subtitles cost money for every minute a run is
 * going, and the hub keeps a run going for as long as a page holds its socket
 * open (cloudflare/live-subs: the run stops five minutes after the last viewer
 * leaves). So the subtitle rail holds the socket only while its viewer is
 * watching: the player is playing and the tab can be seen. A player that was
 * never started, one that was paused and left, and a tab in the background
 * all let go of the socket after a grace period; the rail reconnects when the
 * viewer is back. A page the browser is about to freeze lets go at once
 * (_subtitles.tsx): its timers stop, so no grace period would ever end.
 *
 * The cost of letting go: lines spoken while the socket is closed never reach
 * this page. A viewer who pauses for longer than the grace and then resumes
 * behind the live edge watches that stretch without subtitles.
 *
 * Pure: the rail feeds it readings of the player clock (_subtitles.tsx).
 */

/** A pause shorter than this keeps the feed: reading chat, a bathroom break. */
export const LIVE_PAUSE_GRACE_MS = 120_000;
/** A tab hidden for less than this keeps the feed: a look at another tab. */
export const LIVE_HIDDEN_GRACE_MS = 120_000;

/**
 * - `unstarted`: the player clock has never moved since the rail was turned on.
 * - `watching`: it moved recently and the tab was visible recently.
 * - `paused`: it has not moved for longer than the grace.
 * - `hidden`: it is moving, but the tab has been hidden for longer than the grace.
 */
export type LiveAttention = 'unstarted' | 'watching' | 'paused' | 'hidden';

export class LiveAttentionTracker {
  private lastTime: number | null = null;
  private movedAt: number | null = null;
  private visibleAt: number | null = null;
  private lastNow: number | null = null;

  /**
   * One reading: the player's clock in seconds (null while it is unknown),
   * whether the tab is visible, and a clock in ms. Any change of the player
   * clock counts as playing, a seek included.
   *
   * `now` should be monotonic (the rail passes `performance.now()`). If it
   * ever goes backwards, the time already counted is kept: a clock set back
   * neither revives a viewer whose grace had run out nor restarts a grace.
   */
  sample(playerTime: number | null, visible: boolean, now: number): LiveAttention {
    if (this.lastNow != null && now < this.lastNow) {
      const back = this.lastNow - now;
      if (this.movedAt != null) this.movedAt -= back;
      if (this.visibleAt != null) this.visibleAt -= back;
    }
    this.lastNow = now;
    if (playerTime != null) {
      if (this.lastTime != null && playerTime !== this.lastTime) this.movedAt = now;
      this.lastTime = playerTime;
    }
    if (visible) this.visibleAt = now;
    if (this.movedAt == null) return 'unstarted';
    if (now - this.movedAt > LIVE_PAUSE_GRACE_MS) return 'paused';
    if (this.visibleAt == null || now - this.visibleAt > LIVE_HIDDEN_GRACE_MS) return 'hidden';
    return 'watching';
  }

  /** Forget everything: the viewer has to be seen playing again (after the page was suspended). */
  reset(): void {
    this.lastTime = null;
    this.movedAt = null;
    this.visibleAt = null;
    this.lastNow = null;
  }
}
