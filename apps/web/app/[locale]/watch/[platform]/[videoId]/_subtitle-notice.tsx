'use client';

/**
 * Accuracy notice shown the first time a viewer turns the AI-translated
 * subtitle rail on. The cues come from a local ASR pass plus an LLM
 * translation (see _subtitles.tsx) — neither step is a human transcript, so
 * the viewer acknowledges that before any cue is rendered.
 *
 * Suppression is split by auth on purpose:
 *   - signed in  → ticking the box writes `ai_subtitle_notice_ack_at` on the
 *                  profile, so it never appears again on any device.
 *   - anonymous  → the box is offered but inert (with a sign-in hint); the
 *                  acknowledgement only lasts the browser session.
 *
 * The dialog NEVER opens on its own. It is always the direct result of the
 * viewer clicking the enable button, so a watch page never greets someone
 * with a modal they didn't ask for.
 */

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/components/i18n-provider';
import { useFocusTrap } from '@/components/use-focus-trap';
import { useHydrated } from '@/components/use-hydrated';

export function SubtitleNotice({
  signedIn,
  onAccept,
  onCancel,
}: {
  signedIn: boolean;
  /** `remember` is only ever true for signed-in viewers. */
  onAccept: (remember: boolean) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [remember, setRemember] = useState(false);
  // Portal target only exists in the browser; render nothing until then.
  const mounted = useHydrated();
  const acceptRef = useRef<HTMLButtonElement | null>(null);
  // Focus lands on Accept, Tab stays inside the panel, and focus returns to
  // the enable button when the notice goes away.
  const dialogRef = useFocusTrap<HTMLDivElement>(mounted, { initialFocus: acceptRef });

  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onCancel();
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onCancel]);

  if (!mounted) return null;

  const dialog = (
    <div
      className="ts-subs-notice-backdrop"
      // Clicking the dimmed area is a cancel, same as Escape. Clicks inside the
      // panel must not bubble out to it.
      onClick={onCancel}
    >
      <div
        ref={dialogRef}
        className="ts-subs-notice"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ts-subs-notice-title"
        aria-describedby="ts-subs-notice-body"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="ts-subs-notice__head">
          <span className="ts-subs-notice__icon" aria-hidden>
            ⚠
          </span>
          <h2 className="ts-subs-notice__title" id="ts-subs-notice-title">
            {t('watch.subsNoticeTitle')}
          </h2>
        </div>

        <p className="ts-subs-notice__body" id="ts-subs-notice-body">
          {t('watch.subsNoticeBody')}
        </p>

        <label
          className={
            signedIn
              ? 'ts-subs-notice__remember'
              : 'ts-subs-notice__remember ts-subs-notice__remember--disabled'
          }
        >
          <input
            type="checkbox"
            checked={remember}
            disabled={!signedIn}
            onChange={(event) => setRemember(event.target.checked)}
          />
          <span>{t('watch.subsNoticeDontShow')}</span>
        </label>
        {!signedIn && (
          <p className="ts-subs-notice__hint">{t('watch.subsNoticeSignInHint')}</p>
        )}

        <div className="ts-subs-notice__actions">
          <button type="button" className="ts-subs-notice__btn" onClick={onCancel}>
            {t('watch.subsNoticeCancel')}
          </button>
          <button
            ref={acceptRef}
            type="button"
            className="ts-subs-notice__btn ts-subs-notice__btn--primary"
            onClick={() => onAccept(signedIn && remember)}
          >
            {t('watch.subsNoticeAccept')}
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(dialog, document.body);
}
