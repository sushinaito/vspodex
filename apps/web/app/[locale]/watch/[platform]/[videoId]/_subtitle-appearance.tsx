'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/components/i18n-provider';
import { useFocusTrap } from '@/components/use-focus-trap';
import { saveSubtitleAppearanceAction } from '@/lib/actions/subtitles';
import {
  DEFAULT_SUBTITLE_APPEARANCE,
  subtitleAppearanceStyle,
  type SubtitleAppearance,
} from '@/lib/subtitles/appearance';

export function SubtitleAppearanceDialog({
  value, savedValue, signedIn, onChange, onSaved, onClose,
}: {
  value: SubtitleAppearance;
  savedValue: SubtitleAppearance;
  signedIn: boolean;
  onChange: (value: SubtitleAppearance) => void;
  onSaved: (value: SubtitleAppearance) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const dialogRef = useFocusTrap<HTMLDivElement>(true);
  const savingRef = useRef(false);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const dirty = JSON.stringify(value) !== JSON.stringify(savedValue);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function update(patch: Partial<SubtitleAppearance>) {
    onChange({ ...value, ...patch });
    setStatus('idle');
  }

  async function save() {
    if (savingRef.current) return;
    savingRef.current = true;
    setStatus('saving');
    try {
      const result = await saveSubtitleAppearanceAction(value);
      if (result.ok) {
        onSaved(value);
        setStatus('saved');
      } else setStatus('error');
    } catch {
      setStatus('error');
    } finally {
      savingRef.current = false;
    }
  }

  return createPortal(
    <div className="ts-subs-notice-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="ts-subs-notice ts-subs-appearance"
        role="dialog" aria-modal="true" aria-labelledby="subs-appearance-title"
        onClick={(event) => event.stopPropagation()}>
        <div className="ts-subs-notice__head">
          <h2 id="subs-appearance-title" className="ts-subs-notice__title">{t('watch.subsAppearance')}</h2>
        </div>
        <div className="ts-subs-appearance__preview" style={subtitleAppearanceStyle(value) as CSSProperties}
          aria-label={t('watch.subsPreview')}>
          <div className="ts-subs-appearance__sample">
            <div className="ts-watch-subs__lines">
              <div className="ts-watch-subs__zh" lang="zh-Hant">今天也一起度過愉快的時光吧。</div>
              {value.showJapanese ? <div className="ts-watch-subs__ja" lang="ja">今日も一緒に楽しい時間を過ごしましょう。</div> : null}
            </div>
          </div>
        </div>
        <fieldset disabled={status === 'saving'} style={{ border: 0, padding: 0, margin: 0 }}>
          {([
            ['fontSize', 'watch.subsFontSize', 12, 64, 'px'],
            ['textOpacity', 'watch.subsTextOpacity', 0, 100, '%'],
            ['backgroundOpacity', 'watch.subsBackgroundOpacity', 0, 100, '%'],
          ] as const).map(([key, label, min, max, unit]) => (
            <label key={key} className="ts-subs-appearance__field">
              <span className="ts-subs-appearance__label"><span>{t(label)}</span><span>{value[key]}{unit}</span></span>
              <input type="range" min={min} max={max} step={1} value={value[key]}
                aria-label={t(label)} aria-valuetext={`${value[key]}${unit}`}
                onChange={(event) => update({ [key]: Number(event.target.value) })} />
            </label>
          ))}
          <label className="ts-subs-appearance__field">
            <span className="ts-subs-appearance__label"><span>{t('watch.subsColor')}</span><span>{value.color.toUpperCase()}</span></span>
            <input type="color" value={value.color} onChange={(event) => update({ color: event.target.value })} />
          </label>
          <label className="ts-subs-notice__remember">
            <input type="checkbox" checked={value.showJapanese}
              onChange={(event) => update({ showJapanese: event.target.checked })} />
            <span>{t('watch.subsShowJapanese')}</span>
          </label>
        </fieldset>
        <p className="ts-subs-appearance__status" role="status">
          {status === 'error' ? t('watch.subsSaveError')
            : status === 'saving' ? t('watch.subsSaving')
            : status === 'saved' && !dirty ? t('watch.subsSaved')
            : signedIn ? t('watch.subsSaveHint') : t('watch.subsGuestHint')}
        </p>
        <div className="ts-subs-notice__actions">
          <button type="button" className="ts-subs-notice__btn" disabled={status === 'saving'}
            onClick={() => { onChange(DEFAULT_SUBTITLE_APPEARANCE); setStatus('idle'); }}>{t('watch.subsReset')}</button>
          <button type="button" className="ts-subs-notice__btn" onClick={onClose}>{t('watch.subsDone')}</button>
          {signedIn ? <button type="button" className="ts-subs-notice__btn ts-subs-notice__btn--primary"
            disabled={!dirty || status === 'saving'} onClick={() => void save()}>{t('watch.subsSaveAccount')}</button> : null}
        </div>
      </div>
    </div>, document.body,
  );
}
