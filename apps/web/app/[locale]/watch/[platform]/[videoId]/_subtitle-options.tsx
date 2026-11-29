'use client';

import { createPortal } from 'react-dom';
import { useI18n } from '@/components/i18n-provider';
import { useFocusTrap } from '@/components/use-focus-trap';

export function SubtitleOptions({ cue, sourceLang, targetLang, floating, canReport,
  onAppearance, onReport, onFloat, onHide, onClose,
}: {
  cue: { zh: string; ja: string } | null;
  sourceLang: string;
  targetLang: string;
  floating: boolean;
  canReport: boolean;
  onAppearance: () => void;
  onReport: () => void;
  onFloat: () => void;
  onHide: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const ref = useFocusTrap<HTMLDivElement>(true, { onEscape: onClose });
  return createPortal(
    <div className="ts-subs-notice-backdrop ts-subs-options-backdrop" onClick={onClose}>
      <div ref={ref} className="ts-subs-notice ts-subs-options" role="dialog" aria-modal="true"
        aria-labelledby="subs-options-title" onClick={(e) => e.stopPropagation()}>
        <div className="ts-subs-options__head">
          <h2 id="subs-options-title">{t('watch.subsOptions')}</h2>
          <button type="button" onClick={onClose} aria-label={t('watch.subsDone')}>×</button>
        </div>
        {cue ? <div className="ts-subs-options__cue">
          <b lang={targetLang}>{cue.zh}</b><span lang={sourceLang}>{cue.ja}</span>
        </div> : null}
        <button type="button" onClick={onAppearance}><span aria-hidden>Aa</span>{t('watch.subsAppearance')}</button>
        {canReport ? <button type="button" disabled={!cue} onClick={onReport}>
          <span aria-hidden>⚑</span>{t('watch.subsFeedbackReport')}
        </button> : null}
        <button type="button" onClick={onFloat}><span aria-hidden>↗</span>{t(floating ? 'watch.subsDock' : 'watch.subsFloat')}</button>
        <button type="button" onClick={onHide}><span aria-hidden>×</span>{t('watch.subsHide')}</button>
      </div>
    </div>, document.body,
  );
}
