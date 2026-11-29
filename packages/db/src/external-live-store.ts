import type {Platform} from '@tsukimi/platform';
import type {ExternalLiveClaim,ExternalLiveResult,TwitchReservation} from './external-live';

/** Explicit storage boundary; it neither creates a connection nor activates
 * the daemon. Resolver completion uses its own atomic storage boundary. */
export interface NativeExternalLiveQueue {
  readonly externalLiveStorage:'d1';
  request(person:string,platform:Platform|null):Promise<void>;
  requestViewer(person:string,platform?:Platform|null):Promise<void>;
  claim(platform:Platform):Promise<ExternalLiveClaim[]>;
  reserveTwitch(options:{viewer:boolean;archive:boolean}):Promise<TwitchReservation>;
}

export interface NativeExternalLiveFinisher {
  readonly externalLiveStorage:'d1';
  finish(claim:ExternalLiveClaim,result:ExternalLiveResult):Promise<boolean>;
  /** releaseExternalLive (#1363): hands back claims whose check never started,
   * each under its own lease and nothing else; returns how many were released. */
  release(claims:ExternalLiveClaim[]):Promise<number>;
}

/** open_external_live_cup_windows (migration 0118) at the default instant,
 * with the worker wrapper's `open` (a scheduled window covers now). */
export interface NativeExternalLiveCupWindows {
  readonly externalLiveStorage:'d1';
  openCupWindows(signal?:AbortSignal):Promise<{granted:number;open:boolean}>;
}

export interface ExternalHistoryClaim {
  id:string;
  platform_video_id:string;
  channel_id:string|null;
  lease:string;
}
export interface ExternalHistoryResult {
  status:'live'|'ended';
  actualStartAt:Date;
  actualEndAt:Date|null;
}
export interface NativeExternalHistory {
  readonly externalLiveStorage:'d1';
  claimHistory():Promise<ExternalHistoryClaim[]>;
  finishHistory(claim:ExternalHistoryClaim,result:ExternalHistoryResult):Promise<void>;
}
