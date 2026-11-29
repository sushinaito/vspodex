import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1OgReadStore} from './d1-read-store';
import type { Platform } from '@tsukimi/db';
import { createPostgresOgReadStore } from './postgres-read-store';
export interface OgReadStore { thumbnail(platform: Platform, videoId: string): Promise<string | null> }
/** PostgreSQL remains selected until full website cutover acceptance. */
export function getOgReadStore(): OgReadStore { return getNativeWebStore(createD1OgReadStore)??createPostgresOgReadStore(); }
