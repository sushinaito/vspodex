/**
 * Renders the "Also in this event" badge under the channel row on the watch
 * page — the co-participation affordance for LARGE events (tournaments, the
 * VCR Rust server). Distinct from `CollaboratorsRow` (the "feat." teammate
 * chips): membership in a big multi-team event is NOT a claim that these
 * streamers are collaborating — they may be on opposing teams — so this
 * surface deliberately reads as "also live in the same event," never "feat."
 *
 * Returns null for streams not in a large event; small collab events keep
 * rendering their members as teammate chips via CollaboratorsRow.
 */
import Link from 'next/link';
import { avatarAt } from '@/lib/img';
import { getStreamEventParticipation } from '@/lib/events/queries';
import { tFor } from '@/lib/i18n-server';
import type { Locale } from '@/lib/i18n';
import { withSlotDeadline } from './_slot-deadline';

interface Props {
  streamId: string;
  locale: Locale;
}

function avatarInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '？';
  return Array.from(trimmed)[0] ?? '？';
}

export async function EventParticipationRow({ streamId, locale }: Props) {
  // Bounded (see _slot-deadline.ts): renders in the streamed tail, where an
  // unbounded read pins the response stream until the 40s maxDuration kill.
  const participation = await withSlotDeadline('eventParticipation', null, () =>
    getStreamEventParticipation(streamId),
  );
  if (!participation || participation.participants.length === 0) return null;

  const t = tFor(locale);

  return (
    <div className="ts-watch-event" data-event-slug={participation.eventSlug}>
      <span className="ts-watch-event__label">
        {t('watch.eventCoParticipationLabel')}
        <span className="ts-watch-event__title">{participation.eventTitle}</span>
      </span>
      <ul className="ts-watch-event__list">
        {participation.participants.map((p) => {
          const avatar = avatarAt(p.channelAvatarUrl, 48);
          const badge =
            p.status === 'live'
              ? t('watch.partnerBadgeLive')
              : t('watch.partnerBadgeSoon');
          return (
            <li key={p.channelSlug} className="ts-watch-event__item" data-status={p.status}>
              <Link
                href={`/watch/${p.platform}/${encodeURIComponent(p.platformVideoId)}`}
                prefetch={false}
                className="ts-watch-event__link"
              >
                {avatar ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={avatar}
                    alt=""
                    className="ts-watch-event__avatar"
                    loading="lazy"
                    decoding="async"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <span className="ts-watch-event__avatar ts-watch-event__avatar--fallback" aria-hidden="true">
                    {avatarInitial(p.channelDisplayName)}
                  </span>
                )}
                <span className="ts-watch-event__name">{p.channelDisplayName}</span>
                <span
                  className={`ts-watch-event__badge ts-watch-event__badge--${p.status}`}
                  aria-label={t('watch.partnerBadgeAria', { label: badge })}
                >
                  {badge}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
