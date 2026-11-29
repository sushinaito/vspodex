import { listClipsForStream } from '@/lib/clips/queries';
import { getUserClipState } from '@/lib/clips/queries';
import type { ClipCardRow } from '@/lib/clips/queries';
import { getSession } from '@/lib/auth/session';
import { clipMatchesLanguage, defaultLanguageParamForLocale } from '@/lib/clips/filters';
import type { Locale } from '@/lib/i18n';
import { WatchClipsPanel } from './_clips-panel';
import { withSlotDeadline } from './_slot-deadline';

const WATCH_CLIP_QUERY_LIMIT = 60;

interface Props {
  streamId: string;
  locale: Locale;
}

/**
 * Clips of the stream currently being watched.
 *
 * Renders NOTHING when there are none — which is the common case. Most
 * streams are never clipped, and the clip guideline forbids posting until at
 * least an hour after a broadcast ends, so a live stream will essentially
 * never have any. An always-present empty panel would be noise on every
 * watch page.
 *
 * Unlike /clips, the query is NOT language-filtered: the panel's own
 * language/Shorts control filters the loaded rows in the browser, because
 * pushing those choices through the URL would re-render the watch page and
 * replace the player iframe. One unfiltered query per stream also collapses
 * what used to be a separate cache entry per locale.
 */
export async function WatchClips({ streamId, locale }: Props) {
  // Every read is bounded (see _slot-deadline.ts): this renders in the
  // streamed tail, where an unbounded await pins the response stream until
  // the 40s maxDuration kill. Clips and session in parallel so the worst
  // case is one deadline, not two; a timed-out session degrades to the
  // signed-out view of the panel.
  const [clips, session] = await Promise.all([
    withSlotDeadline('watchClips', [] as ClipCardRow[], () =>
      listClipsForStream(streamId, {
        // Fetch enough matching rows for the client-side "Show more"
        // expansion. The initial render is still capped at five in
        // WatchClipsList.
        limit: WATCH_CLIP_QUERY_LIMIT,
      }),
    ),
    withSlotDeadline('watchClips:session', null, () => getSession()),
  ]);
  if (clips.length === 0) return null;

  const profile = session?.profile ?? null;
  const userState = profile
    ? await withSlotDeadline('watchClips:userState', null, () => getUserClipState(profile.id))
    : null;

  // Auto-widen, same rule as /clips: the locale default is a helpful guess,
  // not the viewer's choice, so it must never strand them on an empty panel
  // when the stream's only clips are in another language. Resolved here
  // rather than in the client so the first paint already agrees with itself.
  const localeLanguage = defaultLanguageParamForLocale(locale);
  const initialLanguage = clips.some((clip) => clipMatchesLanguage(clip.language, localeLanguage))
    ? localeLanguage
    : 'all';

  return (
    <WatchClipsPanel
      clips={clips}
      signedIn={Boolean(session?.profile)}
      favoriteIds={userState?.favoriteIds ?? []}
      blockedClipIds={userState?.blockedClipIds ?? []}
      blockedChannelIds={userState?.blockedChannelIds ?? []}
      initialLanguage={initialLanguage}
    />
  );
}
