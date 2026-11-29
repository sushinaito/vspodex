'use client';

import { useActionState, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { useTheme } from '@/components/theme-provider';
import type { TranslationKey } from '@/lib/i18n';
import { ACCENT_HEX } from '@/lib/accent-on';
import { DEFAULT_ACCENT, SITE_NAME } from '@/lib/brand';
import {
  updateAppearanceAction,
  type UpdateAppearanceResult,
} from '@/lib/actions/profile';

const PRESET_SWATCHES: { hex: string; label: string; labelKey?: TranslationKey }[] = [
  { hex: DEFAULT_ACCENT, label: SITE_NAME },
  { hex: '#b0c4de', label: '花芽すみれ' },
  { hex: '#86b300', label: 'Misskey lime' },
  { hex: '#22c55e', label: 'Emerald', labelKey: 'settings.accentEmerald' },
  { hex: '#06b6d4', label: 'Cyan', labelKey: 'settings.accentCyan' },
  { hex: '#3b82f6', label: 'Blue', labelKey: 'settings.accentBlue' },
  { hex: '#8b5cf6', label: 'Violet', labelKey: 'settings.accentViolet' },
  { hex: '#ec4899', label: 'Pink', labelKey: 'settings.accentPink' },
  { hex: '#f02868', label: 'Camellia' },
  { hex: '#f97316', label: 'Orange', labelKey: 'settings.accentOrange' },
];

interface AppearanceInitial {
  themePreference: 'dark' | 'light';
  accentColor: string | null;
  oshiAccentColor: string | null;
  oshiName: string | null;
}

export function AppearanceSettings({ initial }: { initial: AppearanceInitial }) {
  const { t } = useI18n();
  const router = useRouter();
  const { hydrated, beginAppearanceSave, previewTheme, previewAccent } = useTheme();
  const [theme, setTheme] = useState<'dark' | 'light'>(initial.themePreference);
  const [accent, setAccent] = useState<string>(initial.accentColor ?? DEFAULT_ACCENT);
  const isDefaultAccent = accent.toLowerCase() === DEFAULT_ACCENT.toLowerCase();

  const [state, formAction, pending] = useActionState<UpdateAppearanceResult | null, FormData>(
    async (prev, fd) => {
      const finishSave = beginAppearanceSave();
      let saved: { theme: 'dark' | 'light'; accent: string | null } | undefined;
      try {
        const result = await updateAppearanceAction(prev, fd);
        if (result.ok) {
          // Use the returned submitted values; the draft can change in flight.
          saved = result;
          router.refresh();
        }
        return result;
      } finally {
        // Release deferred System changes on success, failure and rejection,
        // including when the form has unmounted during the request.
        finishSave(saved);
      }
    },
    null,
  );

  // Wait for the controller to capture ThemeScript's cookie value before a
  // preview can touch the document. Cleanup restores the latest saved/System
  // resolution without persisting this temporary choice.
  useEffect(() => {
    if (!hydrated) return;
    return previewTheme(theme);
  }, [hydrated, previewTheme, theme]);

  useEffect(() => {
    if (!hydrated) return;
    return previewAccent(accent);
  }, [accent, hydrated, previewAccent]);

  return (
    <form action={formAction} className="ts-settings-form">
      <input type="hidden" name="themePreference" value={theme} />
      <input
        type="hidden"
        name="accentColor"
        value={isDefaultAccent ? '' : accent}
      />

      <div className="ts-settings-subsection">
        <div className="ts-settings-subsection__head">
          <h3 className="ts-settings-subsection__title">{t('settings.themeTitle')}</h3>
          <p className="ts-settings-subsection__sub">{t('settings.themeDescription')}</p>
        </div>
        <div className="ts-settings-segmented" role="radiogroup" aria-label={t('settings.themeTitle')}>
          <button
            type="button"
            role="radio"
            aria-checked={theme === 'dark'}
            data-selected={theme === 'dark' ? 'true' : undefined}
            className="ts-settings-segmented__option"
            onClick={() => setTheme('dark')}
          >
            <span className="ts-settings-segmented__dot ts-settings-segmented__dot--dark" aria-hidden />
            <span>{t('settings.themeDark')}</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={theme === 'light'}
            data-selected={theme === 'light' ? 'true' : undefined}
            className="ts-settings-segmented__option"
            onClick={() => setTheme('light')}
          >
            <span className="ts-settings-segmented__dot ts-settings-segmented__dot--light" aria-hidden />
            <span>{t('settings.themeLight')}</span>
          </button>
        </div>
      </div>

      <div className="ts-settings-subsection">
        <div className="ts-settings-subsection__head">
          <h3 className="ts-settings-subsection__title">{t('settings.accentTitle')}</h3>
          <p className="ts-settings-subsection__sub">{t('settings.accentDescription')}</p>
        </div>

        <div className="ts-settings-swatches" role="radiogroup" aria-label={t('settings.accentTitle')}>
          {initial.oshiAccentColor && ACCENT_HEX.test(initial.oshiAccentColor) && (
            <button
              type="button"
              role="radio"
              aria-checked={accent.toLowerCase() === initial.oshiAccentColor.toLowerCase()}
              className="ts-settings-swatch ts-settings-swatch--oshi"
              style={{ backgroundColor: initial.oshiAccentColor }}
              data-selected={accent.toLowerCase() === initial.oshiAccentColor.toLowerCase() ? 'true' : undefined}
              onClick={() => setAccent(initial.oshiAccentColor!)}
              title={initial.oshiName ? t('settings.accentOshi') + ` · ${initial.oshiName}` : t('settings.accentOshi')}
              aria-label={t('settings.accentOshi')}
            >
              <Icon name="starF" size={12} />
            </button>
          )}
          {PRESET_SWATCHES.map((s) => (
            <button
              key={s.hex}
              type="button"
              role="radio"
              aria-checked={accent.toLowerCase() === s.hex}
              className="ts-settings-swatch"
              style={{ backgroundColor: s.hex }}
              data-selected={accent.toLowerCase() === s.hex ? 'true' : undefined}
              onClick={() => setAccent(s.hex)}
              aria-label={s.labelKey ? t(s.labelKey) : s.label}
              title={s.labelKey ? t(s.labelKey) : s.label}
            />
          ))}
          <label className="ts-settings-swatch ts-settings-swatch--custom" title={t('settings.accentCustom')}>
            <input
              type="color"
              value={accent}
              onChange={(e) => setAccent(e.target.value)}
              aria-label={t('settings.accentCustom')}
            />
            <span aria-hidden>＋</span>
          </label>
        </div>

        <div className="ts-settings-accent-row">
          <code className="ts-settings-accent-row__hex" aria-live="polite">{accent}</code>
          {!isDefaultAccent && (
            <button
              type="button"
              className="ts-button-ghost ts-button-ghost--sm"
              onClick={() => setAccent(DEFAULT_ACCENT)}
            >
              <Icon name="x" size={12} />
              {t('settings.accentReset')}
            </button>
          )}
        </div>
      </div>

      <div className="ts-settings-actions">
        <button type="submit" disabled={pending} className="ts-button-primary">
          <Icon name="check" size={14} />
          {pending ? t('settings.appearanceApplying') : t('settings.appearanceApply')}
        </button>
      </div>

      {state && (
        <div className={`ts-settings-notice ${state.ok ? 'is-success' : 'is-error'}`} role="status">
          {state.ok ? t('settings.appearanceSaved') : t(state.errorKey)}
        </div>
      )}
    </form>
  );
}
