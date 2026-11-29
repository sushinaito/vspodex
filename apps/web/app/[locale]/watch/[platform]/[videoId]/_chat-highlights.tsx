/**
 * Server entry for the chat-highlights panel. Fetches the bundled chat
 * ingest data (totals, roster appearances, notable events) and hands it to
 * `ChatHighlightsPanel`, which owns the client-side UI state (tabs,
 * collapse-toggle persistence).
 *
 * YouTube always mounts the client panel so it can observe a later go-live
 * transition. The client decides whether there is enough data to display.
 *
 * ToS posture unchanged: this panel renders OUTSIDE the embed; nothing
 * here overlays the YouTube player.
 */
import { getStreamCollaborators } from '@/lib/collaborators/queries';
import { getStreamChatHighlights } from '@/lib/chat/queries';
import type { MonitorSeries } from '@/lib/chat/highlights-shared';
import type { Locale } from '@/lib/i18n';
import { toIsoOrNull } from '@/lib/utils';
import { ChatHighlightsPanel } from './_chat-highlights-panel';
import { withSlotDeadline } from './_slot-deadline';

interface Props {
  includeCollaborators?: boolean;
  refreshCollaborators?: boolean;
  streamId: string;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  locale: Locale;
  streamStatus: 'live' | 'scheduled' | 'ended';
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  /** Bounded page-started read; await here, never in the primary player gate. */
  monitor: MonitorSeries | null | Promise<MonitorSeries | null>;
}

export async function ChatHighlights({
  streamId,
  includeCollaborators = false,
  refreshCollaborators = false,
  platform,
  platformVideoId,
  locale,
  streamStatus,
  actualStartAt,
  actualEndAt,
  monitor,
}: Props) {
  // Twitch chat isn't ingested by this pipeline; the query would return null
  // anyway but we shortcut the DB roundtrip.
  if (platform !== 'youtube') return null;

  // Both reads are already independently bounded. Reuse the page-started
  // monitor promise instead of issuing a second query. This concurrency is
  // outside cachedQuery; its callbacks still run one statement at a time.
  const [data, resolvedMonitor, collaborators] = await Promise.all([
    withSlotDeadline('chatHighlights', null, () => getStreamChatHighlights(streamId)),
    monitor,
    includeCollaborators
      ? withSlotDeadline('collaboratorsRow', [], () => getStreamCollaborators(streamId))
      : [],
  ]);

  // A deadline miss here used to stick as empty SC / mod tabs on ended
  // streams — the client poll is live-only. ChatHighlightsPanel retries
  // once against /api/stream/.../highlights when the payload looks
  // truncated (see highlightsListLooksIncomplete).

  // Live/scheduled streams with no data yet still MOUNT the panel — the
  // client component renders nothing until data exists (so the visuals are
  // unchanged) but keeps its status listener + poll alive. The previous
  // server-side `return null` here meant the panel could never appear
  // mid-session when a scheduled stream went live: nothing was mounted to
  // notice the flip, and this force-dynamic page never re-renders itself.

  return (
    <ChatHighlightsPanel
      seedFetchedAtMs={data?.fetchedAtMs !== undefined && resolvedMonitor?.fetchedAtMs !== undefined
        ? Math.min(data.fetchedAtMs, resolvedMonitor.fetchedAtMs)
        : undefined}
      collaborators={collaborators}
      refreshCollaborators={refreshCollaborators}
      data={data}
      monitor={resolvedMonitor}
      platform={platform}
      platformVideoId={platformVideoId}
      locale={locale}
      streamStatus={streamStatus}
      actualStartAtIso={toIsoOrNull(actualStartAt)}
      actualEndAtIso={toIsoOrNull(actualEndAt)}
    />
  );
}
