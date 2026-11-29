export const YOUTUBE_STATUS_FRAME_MS = 30_000;
const MAX_ROUND_TRIP_MS = 500;
const MAX_SAMPLE_AGE_MS = 90_000;
const DRIFT_ALLOWANCE_MS = 50;
const ADMISSION_PHASE_MS = 100;

/** All local instants are monotonic, not worker wall-clock timestamps. */
export interface YouTubeFramePlan {
  frame: number;
  dispatchAt: number;
  expiresAt: number;
}

/** A database timestamp sampled anywhere between send and commit receipt puts
 * database time in [stamp, stamp + RTT] at receipt. Keep both ends: schedule
 * after the lower bound enters a frame, expire before the upper bound leaves.
 * Supported healthy timing: RTT <=500ms, relative drift <=50ms over <=90s,
 * and the next claim reaches SQL within 750ms minus the sample's RTT (250ms
 * at the cap; phase <=950ms). The cap was 400ms until Render's evening
 * requests began entering Cloudflare in Europe at ~400-430ms (2026-10-26).
 * Slower work is denied by SQL's unchanged first-second guard and counts as a
 * missed control frame; never retry/catch up a frame.
 * A slower measurement neither replaces nor discards a still-valid earlier
 * sample; a failed claim already leaves it in place.
 */
export class YouTubeFrameClock {
  private sample: { server: number; received: number; roundTrip: number } | null = null;

  observe(server: number, sent: number, received: number): boolean {
    const roundTrip = received - sent;
    const shaped = Number.isFinite(server) && Number.isFinite(sent) && Number.isFinite(received) && roundTrip >= 0;
    if (shaped && roundTrip <= MAX_ROUND_TRIP_MS) {
      this.sample = { server, received, roundTrip };
      return true;
    }
    // Keep the earlier sample (next() still enforces its 90s horizon) while the
    // new stamp lies inside the interval it predicts for [sent, received]. A
    // malformed, out-of-order or inconsistent reading (a clock step) requires a
    // new sample, as before.
    const s = this.sample;
    const consistent = shaped && s !== null && sent >= s.received
      && server >= s.server + (sent - s.received) - DRIFT_ALLOWANCE_MS
      && server <= s.server + (received - s.received) + s.roundTrip + DRIFT_ALLOWANCE_MS;
    if (!consistent) this.sample = null;
    return false;
  }

  next(now: number): YouTubeFramePlan | null {
    const s = this.sample;
    if (!s || !Number.isFinite(now) || now < s.received) return null;
    const age = now - s.received;
    const upper = s.server + age + s.roundTrip + DRIFT_ALLOWANCE_MS;
    const frame = Math.floor(upper / YOUTUBE_STATUS_FRAME_MS) + 1;
    const start = frame * YOUTUBE_STATUS_FRAME_MS;
    const dispatchAt = s.received + start + ADMISSION_PHASE_MS - s.server + DRIFT_ALLOWANCE_MS;
    const expiresAt = s.received + start + 10_000 - s.server - s.roundTrip - DRIFT_ALLOWANCE_MS;
    // The mapping must cover the entire next frame, including final COMMIT.
    if (expiresAt - s.received > MAX_SAMPLE_AGE_MS || dispatchAt <= now) return null;
    return { frame, dispatchAt, expiresAt };
  }
}
