'use client';

import { useActionState, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { updateLanguageAction, type UpdateLanguageResult } from '@/lib/actions/profile';
import { getLocaleLabel, LOCALE_OPTIONS, type Locale } from '@/lib/i18n';

export function LanguageSettings({ initialLocale }: { initialLocale: Locale }) {
  const router = useRouter();
  const { t } = useI18n();
  const [selectedLocale, setSelectedLocale] = useState<Locale>(initialLocale);
  const [state, formAction, pending] = useActionState<UpdateLanguageResult | null, FormData>(
    async (prev, fd) => updateLanguageAction(prev, fd),
    null,
  );

  useEffect(() => {
    setSelectedLocale(initialLocale);
  }, [initialLocale]);

  useEffect(() => {
    if (!state?.ok) return;
    setSelectedLocale(state.locale);
    router.refresh();
  }, [router, state]);

  const appliedLocale = state?.ok ? state.locale : initialLocale;

  return (
    <form action={formAction} className="ts-settings-form">
      <div className="ts-settings-field">
        <label className="ts-settings-label" htmlFor="settings-locale">
          {t('settings.languageField')}
        </label>
        <select
          id="settings-locale"
          name="locale"
          value={selectedLocale}
          onChange={(event) => setSelectedLocale(event.currentTarget.value as Locale)}
          className="ts-settings-input"
        >
          {LOCALE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      <div className="ts-settings-actions ts-settings-actions--split">
        <p className="ts-settings-profile__hint">
          {t('settings.languageCurrent', { language: getLocaleLabel(appliedLocale) })}
        </p>
        {/* Stays enabled for the displayed language: it may come from the
            locale cookie (an explicit language URL) while the account still
            stores another, and applying it is how the account gets it. */}
        <button type="submit" disabled={pending} className="ts-button-primary">
          <Icon name="check" size={14} />
          {pending ? t('settings.languageApplying') : t('settings.languageApply')}
        </button>
      </div>

      {state && (
        <div className={`ts-settings-notice ${state.ok ? 'is-success' : 'is-error'}`} role="status">
          {state.ok ? t('settings.languageSaved') : t(state.errorKey)}
        </div>
      )}
    </form>
  );
}
