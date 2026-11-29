'use client';

import { useActionState, useCallback, useId, useState } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { useI18n } from '@/components/i18n-provider';
import {
  submitFeedbackAction,
  type SubmitFeedbackResult,
} from '@/lib/actions/feedback';
import type { TranslationKey } from '@/lib/i18n';
import {
  FEEDBACK_CATEGORIES,
  MAX_FEEDBACK_BODY_LENGTH,
  type FeedbackCategory,
} from '@/lib/feedback';

const CATEGORY_LABEL: Record<FeedbackCategory, TranslationKey> = {
  bug: 'settings.feedbackBug',
  idea: 'settings.feedbackIdea',
  other: 'settings.feedbackOther',
};

export interface FeedbackFormProps {
  initialCategory?: FeedbackCategory;
  /** Path the form was opened from; stored as bug-report context. */
  pagePath?: string | null;
  /** Fires once per successful submission (the dialog swaps to its done view). */
  onSuccess?: () => void;
}

/**
 * The product-feedback form, shared by /settings and the sidebar dialog. The
 * same server action serves both, signed in or not. The `website` field is a
 * honeypot: hidden from people and screen readers, left empty by every real
 * submission.
 */
export function FeedbackForm({ pagePath = null, onSuccess, initialCategory = 'bug' }: FeedbackFormProps) {
  const { t } = useI18n();
  const legendId = useId();
  const bodyId = useId();
  const [category, setCategory] = useState<FeedbackCategory>(initialCategory);
  const [body, setBody] = useState('');
  // Reset inside the action itself (it already runs in a transition) rather
  // than in an effect keyed on `state`, so a success never needs a second
  // render pass to clear the fields or notify the dialog.
  const submit = useCallback(
    async (prev: SubmitFeedbackResult | null, formData: FormData) => {
      // A rejected call (an HTTP 500, a dropped connection) stays in the form:
      // in the sidebar dialog a throw here would reach global-error.
      let result: SubmitFeedbackResult;
      try {
        result = await submitFeedbackAction(prev, formData);
      } catch (error) {
        // Next's own control flow (a redirect from the action) must reach Next.
        unstable_rethrow(error);
        return { ok: false, errorKey: 'settings.feedbackErrorUnavailable' } as const;
      }
      if (result.ok) {
        setBody('');
        onSuccess?.();
      }
      return result;
    },
    [onSuccess],
  );
  const [state, formAction, pending] = useActionState<SubmitFeedbackResult | null, FormData>(
    submit,
    null,
  );

  return (
    <form action={formAction} className="ts-settings-form">
      <div className="ts-settings-field">
        <p id={legendId} className="ts-settings-label">
          {t('settings.feedbackCategory')}
        </p>
        <div
          className="ts-settings-segmented ts-settings-segmented--triple"
          role="radiogroup"
          aria-labelledby={legendId}
        >
          {FEEDBACK_CATEGORIES.map((value) => {
            const selected = category === value;
            return (
              <label
                key={value}
                className="ts-settings-segmented__option"
                data-selected={selected ? 'true' : undefined}
              >
                <input
                  type="radio"
                  name="category"
                  value={value}
                  checked={selected}
                  onChange={() => setCategory(value)}
                  className="ts-settings-toggle__input"
                />
                {t(CATEGORY_LABEL[value])}
              </label>
            );
          })}
        </div>
      </div>

      <div className="ts-settings-field">
        <label htmlFor={bodyId} className="ts-settings-label">
          {t('settings.feedbackBody')}
        </label>
        <textarea
          id={bodyId}
          name="body"
          className="ts-settings-input"
          rows={6}
          required
          maxLength={MAX_FEEDBACK_BODY_LENGTH}
          value={body}
          onChange={(event) => setBody(event.currentTarget.value)}
          placeholder={t('settings.feedbackPlaceholder')}
          disabled={pending}
        />
        <p className="ts-settings-field__help">
          {t('settings.feedbackCharCount', {
            count: String(body.length),
            max: String(MAX_FEEDBACK_BODY_LENGTH),
          })}
        </p>
      </div>

      {pagePath ? <input type="hidden" name="pagePath" value={pagePath} /> : null}

      <div className="ts-feedback-hp" aria-hidden="true">
        <label>
          Website
          <input type="text" name="website" tabIndex={-1} autoComplete="off" defaultValue="" />
        </label>
      </div>

      <div className="ts-settings-actions">
        <button type="submit" disabled={pending || body.trim().length === 0} className="ts-button-primary">
          {pending ? t('settings.feedbackSubmitting') : t('settings.feedbackSubmit')}
        </button>
      </div>

      {state && (
        <div className={`ts-settings-notice ${state.ok ? 'is-success' : 'is-error'}`} role="status">
          {state.ok ? t('settings.feedbackSaved') : t(state.errorKey)}
        </div>
      )}
    </form>
  );
}
