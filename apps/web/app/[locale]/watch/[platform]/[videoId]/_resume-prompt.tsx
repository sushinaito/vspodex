'use client';

/**
 * "Continue watching?" bar for a stream the viewer has already started.
 *
 * Seeks in place over the shared SEEK_EVENT bus rather than navigating to
 * `?t=`: the player is already mounted, so a reload would cost a fresh embed
 * handshake and — on a live rejoin — throw away the player's state for no
 * reason. The `?t=` route stays as the linkable form used by /history and
 * shared timestamps.
 *
 * Deliberately does NOT auto-seek. Being silently dropped 40 minutes into a
 * stream you opened from the feed is worse than one dismissible prompt, so
 * resuming is always the viewer's click.
 */

import { useState } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { SEEK_EVENT, type SeekEventDetail } from './_description';
import { formatTimecode } from '@/lib/utils';

export function ResumePrompt({
  resumeSeconds,
  durationSeconds,
}: {
  resumeSeconds: number;
  durationSeconds: number | null;
}) {
  const { t } = useI18n();
  const [dismissed, setDismissed] = useState(false);
  const [resumed, setResumed] = useState(false);

  // Rendered from SSR onward — no hold-back timer. A click that lands before
  // the player can seek is no longer dropped by the bus: both platform
  // players park an early seek and apply it once ready. Rendering immediately
  // also removes the ~55px layout shift the delayed bar used to cause above
  // the player.
  if (dismissed) return null;

  const label = formatTimecode(resumeSeconds);
  const percent =
    durationSeconds != null && durationSeconds > 0
      ? Math.min(100, Math.round((resumeSeconds / durationSeconds) * 100))
      : null;

  return (
    <div className="ts-resume" role="status">
      <div className="ts-resume__text">
        <span className="ts-resume__title">{t('watch.resumeTitle')}</span>
        <span className="ts-resume__sub">
          {percent != null
            ? t('watch.resumeSubWithPercent', { time: label, percent })
            : t('watch.resumeSub', { time: label })}
        </span>
      </div>
      <div className="ts-resume__actions">
        <button
          type="button"
          className="ts-resume__go"
          onClick={() => {
            window.dispatchEvent(
              new CustomEvent<SeekEventDetail>(SEEK_EVENT, {
                detail: { seconds: resumeSeconds },
              }),
            );
            setResumed(true);
            // Leave the confirmation up briefly so the click reads as having
            // done something even when the player is off-screen.
            window.setTimeout(() => setDismissed(true), 1500);
          }}
          disabled={resumed}
        >
          {resumed ? t('watch.resumeDone') : t('watch.resumeAction', { time: label })}
        </button>
        <button
          type="button"
          className="ts-resume__dismiss"
          aria-label={t('watch.resumeDismiss')}
          title={t('watch.resumeDismiss')}
          onClick={() => setDismissed(true)}
        >
          ×
        </button>
      </div>
    </div>
  );
}
