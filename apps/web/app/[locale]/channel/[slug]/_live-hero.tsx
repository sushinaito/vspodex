'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { Icon, LiveDot } from '@/components/console/icon';
import { usePlaylist } from '@/components/console/queue-provider';
import { StreamPlaylistPicker } from '@/components/console/stream-playlist-picker';
import { toPlaylistItem, formatCountFull, type ConsoleStreamRow } from '@/components/console/types';
import { thumbAt } from '@/lib/img';
import { LocalTime } from '@/components/local-time';
import { MembersOnlyBadge } from '@/components/members-only-badge';
import { SlotNumber } from '@/components/slot-number';
import { useI18n } from '@/components/i18n-provider';

export function LiveHero({ stream }: { stream: ConsoleStreamRow }) {
  const { canSave, isSaved } = usePlaylist();
  const { t } = useI18n();
  const saved = canSave && isSaved(stream.id);
  const watchHref = `/watch/${stream.platform}/${stream.platformVideoId}`;
  const thumb = thumbAt(stream.thumbnailUrl, 'sd');
  const [pickerOpen, setPickerOpen] = useState(false);
  const queueBtnRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div className="ts-chdet-live">
      <div className="ts-chdet-live__media">
        {thumb && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumb} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
        )}
        <div className="ts-chdet-live__overlay">
          <span className="ts-status--live">
            <LiveDot size={5} /> {t('channel.liveNow')}
          </span>
          {stream.isMembersOnly === true && (
            <MembersOnlyBadge
              variant="card"
              label={t('stream.membersOnlyBadge')}
              hint={t('stream.membersOnlyHint')}
            />
          )}
        </div>
      </div>
      <div className="ts-chdet-live__body">
        <div className="ts-chdet-live__eyebrow">{t('channel.liveNow')}</div>
        <h2 className="ts-chdet-live__title">{stream.title}</h2>
        <div className="ts-chdet-live__metrics">
          {stream.concurrentViewers != null && (
            <div className="ts-chdet-live__metric" data-viewer-count>
              <div className="num">
                <SlotNumber
                  value={stream.concurrentViewers}
                  label={formatCountFull(stream.concurrentViewers)}
                />
              </div>
              <div className="lbl">{t('stream.concurrentViewersLabel')}</div>
            </div>
          )}
          {stream.actualStartAt && (
            <div className="ts-chdet-live__metric">
              <div className="num">
                <LocalTime date={stream.actualStartAt} mode="time" />
              </div>
              <div className="lbl">{t('stream.startedAt')}</div>
            </div>
          )}
        </div>
        <div className="ts-chdet-live__cta">
          <Link href={watchHref} prefetch={false} className="ts-btn ts-btn--primary">
            <Icon name="play" size={11} /> {t('stream.watchNow')}
          </Link>
          <button
            ref={queueBtnRef}
            type="button"
            onClick={() => {
              if (canSave) setPickerOpen((open) => !open);
            }}
            disabled={!canSave}
            className={`ts-btn ts-btn--ghost ts-cs-row__queue-btn${saved ? ' is-on' : ''}`}
            title={canSave ? t('stream.addToPlaylist') : t('stream.loginToAddToPlaylist')}
          >
            <Icon name={saved ? 'check' : 'plus'} size={12} />
            {canSave ? (saved ? t('stream.savedToPlaylist') : t('stream.addToPlaylist')) : t('stream.loginToUse')}
          </button>
        </div>
      </div>
      {pickerOpen && (
        <StreamPlaylistPicker
          stream={toPlaylistItem(stream)}
          anchor={queueBtnRef.current}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}
