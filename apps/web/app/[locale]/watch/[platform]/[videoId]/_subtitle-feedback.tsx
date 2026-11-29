'use client';

import { useCallback, useEffect, useState, useTransition } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/components/i18n-provider';
import { useFocusTrap } from '@/components/use-focus-trap';
import { useHydrated } from '@/components/use-hydrated';
import { reportSubtitleFeedbackAction } from '@/lib/actions/subtitles';
import {
  SUBTITLE_FEEDBACK_REASONS,
  type SubtitleFeedbackReason,
  type ReportableSubtitleCue,
} from '@/lib/subtitles/feedback';
import type { TranslationKey } from '@/lib/i18n';
import { formatTimecode } from '@/lib/utils';

const REASON_LABELS: Record<SubtitleFeedbackReason, TranslationKey> = {
  transcription: 'watch.subsFeedbackReasonTranscription',
  translation: 'watch.subsFeedbackReasonTranslation',
  name_or_term: 'watch.subsFeedbackReasonName',
  missing_or_extra: 'watch.subsFeedbackReasonMissing',
  timing: 'watch.subsFeedbackReasonTiming',
};

export function SubtitleFeedbackDialog({
  platform,
  videoId,
  trackRevision,
  targetLang,
  cue,
  onClose,
}: {
  platform: 'youtube' | 'twitch';
  videoId: string;
  trackRevision: string;
  targetLang: string;
  /** Frozen when Report is clicked, even while playback continues behind the dialog. */
  cue: ReportableSubtitleCue;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const mounted = useHydrated();
  const [reason, setReason] = useState<SubtitleFeedbackReason | null>(null);
  const [error, setError] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [pending, startTransition] = useTransition();
  const dialogRef = useFocusTrap<HTMLDivElement>(mounted);

  const close = useCallback(() => {
    if (!pending) onClose();
  }, [onClose, pending]);

  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') close();
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [close]);

  const submit = useCallback(
    (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!reason || pending) return;
      setError(false);
      startTransition(async () => {
        try {
          const result = await reportSubtitleFeedbackAction({
            platform,
            videoId,
            trackRevision,
            targetLang,
            cueStartMs: cue.s,
            cueEndMs: cue.e,
            reason,
          });
          if (!result.ok) {
            setError(true);
            return;
          }
          setSubmitted(true);
        } catch {
          setError(true);
        }
      });
    },
    [cue.e, cue.s, pending, platform, reason, targetLang, trackRevision, videoId],
  );

  if (!mounted) return null;

  const dialog = (
    <div className="ts-subs-notice-backdrop" onClick={close}>
      <div
        ref={dialogRef}
        className="ts-subs-notice ts-subs-feedback"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ts-subs-feedback-title"
        aria-describedby="ts-subs-feedback-description"
        aria-busy={pending}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="ts-subs-notice__head">
          <span className="ts-subs-notice__icon" aria-hidden>
            ⚑
          </span>
          <h2 className="ts-subs-notice__title" id="ts-subs-feedback-title">
            {t('watch.subsFeedbackTitle')}
          </h2>
        </div>

        <p className="ts-subs-notice__body" id="ts-subs-feedback-description">
          {t('watch.subsFeedbackBody')}
        </p>

        <div className="ts-subs-feedback__cue">
          <span className="ts-subs-feedback__time">
            {formatTimecode(cue.s / 1000)}
          </span>
          <p lang={targetLang}>{cue.zh || '—'}</p>
          <p lang="ja">{cue.ja || '—'}</p>
        </div>

        {submitted ? (
          <>
            <p className="ts-subs-feedback__success" role="status">
              {t('watch.subsFeedbackSuccess')}
            </p>
            <div className="ts-subs-notice__actions">
              <button
                type="button"
                className="ts-subs-notice__btn ts-subs-notice__btn--primary"
                onClick={onClose}
              >
                {t('watch.subsFeedbackDone')}
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={submit}>
            <fieldset className="ts-subs-feedback__reasons" disabled={pending}>
              <legend>{t('watch.subsFeedbackReasonLabel')}</legend>
              {SUBTITLE_FEEDBACK_REASONS.map((option) => (
                <label key={option}>
                  <input
                    type="radio"
                    name="subtitle-feedback-reason"
                    value={option}
                    checked={reason === option}
                    onChange={() => {
                      setReason(option);
                      setError(false);
                    }}
                  />
                  <span>{t(REASON_LABELS[option])}</span>
                </label>
              ))}
            </fieldset>

            {error ? (
              <p className="ts-subs-feedback__error" role="alert">
                {t('watch.subsFeedbackError')}
              </p>
            ) : null}

            <div className="ts-subs-notice__actions">
              <button
                type="button"
                className="ts-subs-notice__btn"
                disabled={pending}
                onClick={close}
              >
                {t('watch.subsFeedbackCancel')}
              </button>
              <button
                type="submit"
                className="ts-subs-notice__btn ts-subs-notice__btn--primary"
                disabled={!reason || pending}
              >
                {pending ? t('watch.subsFeedbackSending') : t('watch.subsFeedbackSubmit')}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );

  return createPortal(dialog, document.body);
}
