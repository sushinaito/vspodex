// Compatibility facade for the player. State actions remain server functions;
// duration observations pass through client admission before invoking the raw
// admin-only server action. Server-side duration callers use music-server.ts.
export {
  getLocalMusicTrackAction,
  setMusicPreferenceAction,
  setMusicResumeStateAction,
} from './music-server';
export { recordPerformanceDurationAction } from '@/lib/music/duration-reporter';
