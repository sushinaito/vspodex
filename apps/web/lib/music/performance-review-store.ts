import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1PerformanceReviewStore} from './d1-performance-review-store';
import type {Platform,PerformanceType,SongType} from '@tsukimi/db';
import {createPostgresPerformanceReviewStore} from './postgres-performance-review-store';
export interface PendingPerformanceRow {
  id: string;
  platform: Platform;
  platformVideoId: string;
  performanceType: PerformanceType;
  titleRaw: string;
  thumbnailUrl: string | null;
  releasedAt: Date | null;
  durationSeconds: number | null;
  classifierScore: number | null;
  classifierReason: string | null;
  channel: {
    id: string;
    slug: string;
    displayName: string;
  };
}

export interface ReasonCount {
  classifierReason: string;
  total: number;
}

export interface SongSuggestion {
  id: string;
  canonicalTitle: string;
  originalArtist: string | null;
  songType: SongType;
  isVspoOriginal: boolean;
}


export type PerformanceApproval={kind:'use-song';performanceId:string;songId:string}|{kind:'create-song';performanceId:string;song:{canonicalTitle:string;originalArtist:string|null;songType:SongType;releaseYear:number|null;isVspoOriginal:boolean}};
export type PerformanceReviewStore=ReturnType<typeof createPostgresPerformanceReviewStore>;
/** PostgreSQL stays authoritative until the complete migration is verified. */
export function getPerformanceReviewStore():PerformanceReviewStore{return getNativeWebStore(createD1PerformanceReviewStore)??createPostgresPerformanceReviewStore();}
