import type { Platform } from '@tsukimi/db';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { getOgReadStore } from '@/lib/og/read-store';

/** One social-card thumbnail with the same visibility and source precedence. */
export async function getStreamPreviewThumbnail(platform: Platform, videoId: string) {
  if (skipBuildTimeQuery()) return null;
  return getOgReadStore().thumbnail(platform, videoId);
}
