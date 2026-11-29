import Link from 'next/link';
import { listClipsForTalent } from '@/lib/clips/queries';
import { talentClipsHref } from '@/lib/clips/filters';
import { translate, type Locale } from '@/lib/i18n';
import { ChannelClipsList } from './_channel-clips-list';

interface Props {
  channelId: string;
  channelSlug: string;
  locale: Locale;
}

/**
 * Clips featuring this talent.
 *
 * Queries through `clip_video_talent`, NOT `clip_video.source_channel_id` —
 * a clip of this talent guesting on someone else's stream has the host's id
 * in `source_channel_id` and would be silently missing from this tab
 * otherwise.
 *
 * Renders null when the talent has no clips; a permanently empty section on
 * every channel page would be dead weight.
 *
 * No session read here, on purpose: this page is CDN-cached and the cache
 * keys on the URL, so the HTML must not depend on who is asking. The viewer's
 * favourites and blocklists are applied client-side by `ChannelClipsList`.
 */
export async function ChannelClipsSection({ channelId, channelSlug, locale }: Props) {
  const feed = await listClipsForTalent(channelId, { limit: 6 });
  if (feed.clips.length === 0) return null;

  return (
    <>
      <div className="ts-section-head">
        <h2 className="ts-section-head__title">{translate(locale, 'clips.channelTab')}</h2>
        <Link href={talentClipsHref(channelSlug)} className="ts-section-head__more">
          {translate(locale, 'common.all')} →
        </Link>
      </div>
      <ChannelClipsList clips={feed.clips} />
    </>
  );
}
