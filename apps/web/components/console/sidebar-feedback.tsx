'use client';

import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { Icon } from './icon';

// The dialog (and the form inside it) only loads on the first click, so the
// rail — mounted on every Console page — does not carry it in its bundle.
const FeedbackDialog = dynamic(
  () => import('@/components/feedback-dialog').then((m) => m.FeedbackDialog),
  { ssr: false },
);

type Variant = 'rail' | 'sheet' | 'notice';

/**
 * "Feedback / bug report" entry at the foot of the console sidebar and of the
 * mobile menu sheet. Opens the feedback popup; no navigation, no fetch, no
 * per-tick work — the rail stays as quiet as before until someone clicks.
 */
export function SidebarFeedback({ variant = 'rail' }: { variant?: Variant }) {
  const { t } = useI18n();
  const pathname = usePathname();
  // The rail persists across navigation, so the popup remembers the path it
  // was opened on: a route change makes it closed without an effect.
  const [openedOn, setOpenedOn] = useState<string | null>(null);
  const open = openedOn !== null && openedOn === pathname;

  return (
    <>
      <button
        type="button"
        className={`ts-cs-feedback ts-cs-feedback--${variant}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('settings.feedbackOpen')}
        title={t('settings.feedbackOpen')}
        onClick={() => setOpenedOn(pathname)}
      >
        <Icon name="note" size={13} />
        {/* Shares its row with the Updates icon, so the full label rides on
            aria-label/title and the visible text stays short. */}
        <span>{t('settings.feedbackShort')}</span>
      </button>
      {open ? <FeedbackDialog onClose={() => setOpenedOn(null)} /> : null}
    </>
  );
}
