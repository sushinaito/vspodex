import type { TranslationKey } from '@/lib/i18n';

type Translate = (key: TranslationKey, values?: Record<string, string | number>) => string;

export function formatMinutesLabel(t: Translate, minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return t('stream.durationMinutes', { count: m });
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0
    ? t('stream.durationHoursMinutes', { hours: h, minutes: rem })
    : t('stream.durationHours', { hours: h });
}
