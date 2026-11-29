'use client';

import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { usePathname } from 'next/navigation';
import { useViewer } from '@/components/auth/viewer-provider';
import { Icon } from '@/components/console/icon';
import { FeedbackForm } from '@/components/feedback-form';
import { useI18n } from '@/components/i18n-provider';
import { useFocusTrap } from '@/components/use-focus-trap';
import { useHydrated } from '@/components/use-hydrated';

/**
 * Feedback / bug-report popup opened from the sidebar foot. Portalled to
 * <body> for the same reason as the account menu: the sticky rail's stacking
 * context would trap it under the music player.
 *
 * Signed-out visitors can submit. Whether the sender is anonymous is learned
 * on the client through `useViewer()`, so nothing here touches the session on
 * the server and the Console routes that mount the rail stay cacheable.
 */
export function FeedbackDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const mounted = useHydrated();
  const pathname = usePathname();
  const { ready, supabaseUserId } = useViewer();
  const anonymous = ready && supabaseUserId === null;
  const [submitted, setSubmitted] = useState(false);
  const dialogRef = useFocusTrap<HTMLDivElement>(mounted);

  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onClose]);

  const onSuccess = useCallback(() => setSubmitted(true), []);

  if (!mounted) return null;

  const dialog = (
    <div className="ts-subs-notice-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        className="ts-subs-notice ts-feedback-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ts-feedback-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="ts-subs-notice__head ts-feedback-dialog__head">
          <span className="ts-subs-notice__icon ts-feedback-dialog__icon" aria-hidden>
            <Icon name="note" size={16} />
          </span>
          <h2 className="ts-subs-notice__title" id="ts-feedback-dialog-title">
            {t('settings.feedbackTitle')}
          </h2>
          <button
            type="button"
            className="ts-feedback-dialog__close"
            aria-label={t('settings.feedbackClose')}
            onClick={onClose}
          >
            <Icon name="x" size={14} />
          </button>
        </div>

        <p className="ts-subs-notice__body">
          {t('settings.feedbackBetaNote')}
          {anonymous ? ` ${t('settings.feedbackAnonymousHint')}` : ''}
        </p>

        {submitted ? (
          <>
            <p className="ts-settings-notice is-success" role="status">
              {t('settings.feedbackSaved')}
            </p>
            <div className="ts-subs-notice__actions">
              <button
                type="button"
                className="ts-subs-notice__btn ts-subs-notice__btn--primary"
                onClick={onClose}
              >
                {t('settings.feedbackDone')}
              </button>
            </div>
          </>
        ) : (
          <FeedbackForm pagePath={pathname} onSuccess={onSuccess} />
        )}
      </div>
    </div>
  );

  return createPortal(dialog, document.body);
}
