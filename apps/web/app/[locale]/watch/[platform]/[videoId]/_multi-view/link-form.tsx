'use client';

import { useId, useState } from 'react';
import { useI18n } from '@/components/i18n-provider';

export type LinkAddResult = 'added' | 'invalid' | 'channel' | 'primary' | 'duplicate' | 'full';

const MESSAGE_KEYS = {
  invalid: 'mvp.linkInvalid',
  channel: 'mvp.linkChannel',
  primary: 'mvp.linkPrimary',
  duplicate: 'mvp.linkDuplicate',
  full: 'mvp.budgetFull',
} as const;

/**
 * One line in the source list: paste a YouTube or Twitch link to add a POV
 * the collaborator detection missed. Lives inside the picker, so the watch
 * page itself gains no new controls.
 */
export function MultiViewLinkForm({ onAdd }: { onAdd: (input: string) => LinkAddResult }) {
  const { t } = useI18n();
  const messageId = useId();
  const [value, setValue] = useState('');
  const [result, setResult] = useState<LinkAddResult | null>(null);
  const error = result && result !== 'added' ? t(MESSAGE_KEYS[result]) : null;
  return (
    <form
      className="ts-mvp__link"
      // The watch page binds player shortcuts (Space, k, m, f, arrows) on
      // window. Keys pressed on this form's button belong to the form; Escape
      // still reaches the picker so it can close.
      onKeyDown={(e) => {
        if (e.key !== 'Escape') e.stopPropagation();
      }}
      onSubmit={(e) => {
        e.preventDefault();
        const next = onAdd(value);
        setResult(next);
        if (next === 'added') setValue('');
      }}
    >
      <div className="ts-mvp__linkrow">
        <LinkIcon />
        <input
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="go"
          value={value}
          placeholder={t('mvp.linkPlaceholder')}
          aria-label={t('mvp.linkLabel')}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? messageId : undefined}
          onChange={(e) => {
            setValue(e.target.value);
            setResult(null);
          }}
        />
        <button type="submit" className="ts-mvp__linkadd" disabled={value.trim() === ''}>
          {t('mvp.linkAdd')}
        </button>
      </div>
      {/* Always mounted so assistive tech is already watching it when the
          first message arrives; success is announced but not shown. */}
      <p
        id={messageId}
        className={`ts-mvp__linkmsg${result === 'added' ? ' ts-sr-only' : ''}`}
        role="status"
        aria-atomic="true"
      >
        {error ?? (result === 'added' ? t('mvp.linkAdded') : '')}
      </p>
    </form>
  );
}

function LinkIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5" />
      <path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5" />
    </svg>
  );
}
