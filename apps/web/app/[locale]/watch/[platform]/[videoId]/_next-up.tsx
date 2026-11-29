import Link from 'next/link';
import { listChannelStreams } from '@/lib/streams/queries';
import type { StreamCardRow } from '@/lib/streams/card-projection';
import { avatarAt, thumbAt } from '@/lib/img';
import { LocalTime } from '@/components/local-time';
import { translate, type Locale } from '@/lib/i18n';
import { withSlotDeadline } from './_slot-deadline';

interface NextUpCardProps {
  channelId: string;
  excludeStreamId: string;
  locale: Locale;
}

export async function NextUpCard({ channelId, excludeStreamId, locale }: NextUpCardProps) {
  // Priority: scheduled > live > nothing. A scheduled stream is the most
  // explicit "what's next" signal — surface it before suggesting a different
  // live broadcast, and never fall back to ended streams since the existing
  // "Recent broadcasts" rail in the aside already lists those.
  //
  // Both reads share ONE deadline (see _slot-deadline.ts): this card renders
  // in the streamed tail, where an unbounded await pins the response stream
  // until the 40s maxDuration kill, and a purely decorative "up next" card
  // is the first thing worth dropping when the pool is wedged.
  const nextUp = await withSlotDeadline<{
    row: StreamCardRow;
    variant: 'scheduled' | 'live';
  } | null>('nextUp', null, async () => {
    const scheduled = await listChannelStreams(channelId, 'scheduled', 5);
    const nextScheduled = scheduled.find((s) => s.id !== excludeStreamId);
    if (nextScheduled) return { row: nextScheduled, variant: 'scheduled' };

    const live = await listChannelStreams(channelId, 'live', 5);
    const otherLive = live.find((s) => s.id !== excludeStreamId);
    if (otherLive) return { row: otherLive, variant: 'live' };

    return null;
  });
  if (!nextUp) return null;
  return <NextUpRow row={nextUp.row} variant={nextUp.variant} locale={locale} />;
}

function NextUpRow({
  row,
  variant,
  locale,
}: {
  row: StreamCardRow;
  variant: 'scheduled' | 'live';
  locale: Locale;
}) {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const label = variant === 'scheduled' ? t('watch.nextUpScheduledLabel') : t('watch.nextUpLiveLabel');
  const timeDate = variant === 'scheduled' ? row.scheduledStartAt : row.actualStartAt;
  return (
    <aside className="ts-watch-nextup" aria-label={t('watch.nextUpTitle')}>
      <div className="ts-watch-nextup__heading">{t('watch.nextUpTitle')}</div>
      <Link
        href={`/watch/${row.platform}/${row.platformVideoId}`}
        prefetch={false}
        className="ts-watch-nextup__card"
      >
        <div className="ts-watch-nextup__thumb">
          {row.thumbnailUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={thumbAt(row.thumbnailUrl, 'mq') ?? undefined}
              alt=""
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
            />
          )}
          {row.channel.avatarUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={avatarAt(row.channel.avatarUrl, 64) ?? undefined}
              alt=""
              className="ts-watch-nextup__avatar"
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
            />
          )}
        </div>
        <div className="ts-watch-nextup__body">
          <div className="ts-watch-nextup__title">{row.title}</div>
          <div className="ts-watch-nextup__meta">
            <span
              className={`ts-watch-nextup__badge ts-watch-nextup__badge--${variant}`}
            >
              {label}
            </span>
            {timeDate && (
              <span className="ts-watch-nextup__time">
                <LocalTime date={timeDate} mode={variant === 'scheduled' ? 'datetime' : 'relative'} />
              </span>
            )}
          </div>
        </div>
      </Link>
    </aside>
  );
}
