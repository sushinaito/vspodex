'use client';

import { ConsolePageShell } from '@/components/console/page-shell';
import { useI18n } from '@/components/i18n-provider';
import './channels.css';

/**
 * Skeleton for the channel directory. The route is CDN-shared, so this is
 * only paid on a cold RSC roundtrip (a revalidation miss, or a soft
 * navigation ahead of the payload) — but when it is paid, the shell keeps
 * the breadcrumb and title stable instead of flashing empty.
 *
 * Shapes match the wall: one band heading and a grid of portrait circles, so
 * the layout doesn't jump when the real rows land.
 *
 * `loading.tsx` receives no params. Locale comes from the `[locale]`
 * layout's `I18nProvider` via `useI18n`, not `getRequestLocale()` /
 * `cookies()` / `DEFAULT_LOCALE`. A server bake of Traditional Chinese
 * would flash the wrong language (and a wrong ARIA label) at every other
 * locale on that roundtrip.
 */
export default function Loading() {
  const { t } = useI18n();
  return (
    <ConsolePageShell
      active="channels"
      crumb={[{ label: t('nav.explore'), href: '/' }, { label: t('nav.channels') }]}
      title={t('channels.title')}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      <div className="ts-cw" aria-busy="true" aria-live="polite">
        <div className="ts-skeleton-block" style={{ height: 32, maxWidth: 380, borderRadius: 999 }} />
        <div className="ts-cw-band">
          <div className="ts-skeleton-block" style={{ height: 12, maxWidth: 140, borderRadius: 4 }} />
          <ul className="ts-cw-grid">
            {Array.from({ length: 18 }, (_, i) => (
              <li key={i} className="ts-cw-tile">
                <div className="ts-cw-tile__link">
                  <div
                    className="ts-skeleton-block ts-cw-tile__portrait"
                    style={{ border: 'none' }}
                  />
                  <div
                    className="ts-skeleton-block"
                    style={{ height: 10, width: '80%', borderRadius: 4 }}
                  />
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </ConsolePageShell>
  );
}
