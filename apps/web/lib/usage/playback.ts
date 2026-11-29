import { getUsageContext, trackEngaged, trackUsage } from './client';
import { usageDay } from './events';

/** Counts wall time only while a real playhead advances; seeks/stalls add zero. */
export class PlaybackMeasure {
  private last: { position: number; at: number } | null = null;
  private day = '';
  private context: unknown = null;
  seconds = 0;
  sample(
    position: number | null,
    playing: boolean,
    now = Date.now(),
    context: unknown = usageDay(now),
  ): number {
    const day = usageDay(now);
    if (this.day !== day || this.context !== context) {
      this.context = context;
      this.day = day;
      this.seconds = 0;
      this.last = null;
    }
    if (context === null) return 0;
    const previous = this.last;
    this.last =
      playing && position !== null && Number.isFinite(position) ? { position, at: now } : null;
    if (!previous || !this.last) return 0;
    const wall = (now - previous.at) / 1000;
    const delta = this.last.position - previous.position;
    if (wall <= 0 || wall > 10 || delta <= 0 || delta > wall * 2.5 + 0.5) return 0;
    const seconds = Math.min(wall, delta);
    this.seconds += seconds;
    return seconds;
  }
}
type Sample = () => { position: number | null; playing: boolean };
const players = new Map<symbol, { read: Sample; measure: PlaybackMeasure }>();
let timer: ReturnType<typeof setInterval> | undefined;
let concurrentSeconds = 0;
let concurrentDay = '';
let concurrentContext: unknown = null;
/** One local timer, shared by watch players; never performs a network request. */
export function registerUsagePlayer(read: Sample): () => void {
  const key = Symbol();
  players.set(key, { read, measure: new PlaybackMeasure() });
  if (!timer)
    timer = setInterval(() => {
      const today = usageDay();
      const context = getUsageContext();
      if (concurrentDay !== today || concurrentContext !== context) {
        concurrentContext = context;
        concurrentDay = today;
        concurrentSeconds = 0;
      }
      const advances: number[] = [];
      for (const player of players.values()) {
        try {
          const s = player.read();
          const seconds = player.measure.sample(
            s.position,
            s.playing && document.visibilityState === 'visible',
            Date.now(),
            context,
          );
          if (seconds > 0) advances.push(seconds);
          if (player.measure.seconds >= 60) trackEngaged();
        } catch {
          player.measure.sample(null, false, Date.now(), context);
        }
      }
      if (advances.length >= 2) {
        advances.sort((a, b) => b - a);
        concurrentSeconds += advances[1]!;
        if (concurrentSeconds >= 15) trackUsage('multiview');
      } else concurrentSeconds = 0;
    }, 5000);
  return () => {
    players.delete(key);
    if (!players.size) {
      clearInterval(timer);
      timer = undefined;
      concurrentSeconds = 0;
    }
  };
}
