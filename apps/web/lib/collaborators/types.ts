export interface StreamCollaboratorRow {
  /** Render-time token inference; retained until classification completes. */
  inferred?: boolean;
  rawName: string;
  reviewStatus: 'approved' | 'pending' | 'rejected';
  /** Resolved roster channel — null when no roster match was found. */
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
  } | null;
  /**
   * Resolved external (non-roster) streamer — present when the classifier's
   * URL-extraction pass matched a YouTube/Twitch link in the description to
   * an admin-approved `external_streamer` row. Mutually exclusive with
   * `channel` (different writers; the schema enforces it). The chip prefers
   * an active temporary watch page, then falls back to `channelUrl`.
   */
  external: {
    id: string;
    displayName: string;
    channelUrl: string | null;
    platform: string | null;
    avatarUrl: string | null;
    /**
     * Most-recent non-expired `external_stream` for this external_streamer.
     * When present, the chip routes INTERNALLY to /watch/{platform}/{videoId}
     * (our temp watch page) instead of off-site to channelUrl. Null when
     * the worker hasn't materialised a temp page yet (talent isn't live /
     * upcoming / recently ended) or all temp pages have expired.
     */
    permanentPlatform?: 'youtube' | 'twitch' | null;
    activeStream: {
      liveVerified?: boolean;
      verifiedUntil?: string | null;
      platform: 'youtube' | 'twitch';
      platformVideoId: string;
      status: 'live' | 'scheduled' | 'ended';
    } | null;
  } | null;
  /**
   * If the collaborator's channel is broadcasting the same event right now
   * (or scheduled / recently ended within the same event_id), the watch
   * link to their POV. Null when there's no matching co-stream.
   */
  relatedStream: {
    platform: 'youtube' | 'twitch';
    platformVideoId: string;
    status: 'live' | 'scheduled' | 'ended';
  } | null;
}
