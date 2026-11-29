'use client';

import { useActionState, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { avatarAt } from '@/lib/img';
import { updateOshiAction, type UpdateOshiResult } from '@/lib/actions/profile';

export interface OshiChannelOption {
  id: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
  accentColor: string | null;
}

interface OshiInitial {
  oshiChannelId: string | null;
}

export function OshiSettings({
  channels,
  initial,
}: {
  channels: OshiChannelOption[];
  initial: OshiInitial;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(initial.oshiChannelId);

  const [state, formAction, pending] = useActionState<UpdateOshiResult | null, FormData>(
    async (prev, fd) => updateOshiAction(prev, fd),
    null,
  );

  useEffect(() => {
    if (state?.ok) router.refresh();
  }, [router, state]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return channels;
    return channels.filter(
      (c) =>
        c.displayName.toLowerCase().includes(q)
        || c.slug.toLowerCase().includes(q),
    );
  }, [channels, query]);

  const selected = useMemo(
    () => channels.find((c) => c.id === selectedId) ?? null,
    [channels, selectedId],
  );

  return (
    <form action={formAction} className="ts-settings-form">
      <input type="hidden" name="oshiChannelId" value={selectedId ?? ''} />

      <div className="ts-settings-oshi-summary" aria-live="polite">
        {selected ? (
          <>
            <OshiAvatar option={selected} size={36} />
            <span className="ts-settings-oshi-summary__name">
              {t('settings.oshiSelected', { name: selected.displayName })}
            </span>
            <button
              type="button"
              className="ts-button-ghost ts-button-ghost--sm"
              onClick={() => setSelectedId(null)}
              disabled={pending}
            >
              <Icon name="x" size={12} />
              {t('settings.oshiClear')}
            </button>
          </>
        ) : (
          <span className="ts-settings-oshi-summary__name ts-settings-oshi-summary__name--muted">
            {t('settings.oshiNone')}
          </span>
        )}
      </div>

      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t('settings.oshiSearchPlaceholder')}
        aria-label={t('settings.oshiSearchPlaceholder')}
        className="ts-settings-input"
      />

      <div className="ts-settings-oshi-grid" role="radiogroup" aria-label={t('settings.oshiTitle')}>
        {filtered.length === 0 ? (
          <p className="ts-settings-profile__hint" style={{ gridColumn: '1 / -1' }}>
            {t('settings.oshiNoResults')}
          </p>
        ) : (
          filtered.slice(0, 60).map((c) => {
            const isSelected = c.id === selectedId;
            return (
              <button
                key={c.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                onClick={() => setSelectedId(isSelected ? null : c.id)}
                className="ts-settings-oshi-card"
                data-selected={isSelected ? 'true' : undefined}
              >
                <OshiAvatar option={c} size={36} />
                <span className="ts-settings-oshi-card__name" title={c.displayName}>
                  {c.displayName}
                </span>
                {isSelected && (
                  <span className="ts-settings-oshi-card__check" aria-hidden>
                    <Icon name="check" size={12} />
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>

      <div className="ts-settings-actions">
        <button type="submit" disabled={pending} className="ts-button-primary">
          <Icon name="check" size={14} />
          {pending ? t('settings.appearanceApplying') : t('settings.oshiApply')}
        </button>
      </div>

      {state && (
        <div className={`ts-settings-notice ${state.ok ? 'is-success' : 'is-error'}`} role="status">
          {state.ok ? t('settings.oshiSaved') : t(state.errorKey)}
        </div>
      )}
    </form>
  );
}

function OshiAvatar({ option, size }: { option: OshiChannelOption; size: number }) {
  const avatar = avatarAt(option.avatarUrl, size);
  if (avatar) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={avatar}
        alt=""
        className="ts-settings-oshi-card__avatar"
        loading="lazy"
        referrerPolicy="no-referrer"
        width={size}
        height={size}
      />
    );
  }
  return (
    <span className="ts-settings-oshi-card__avatar ts-settings-oshi-card__avatar--empty" aria-hidden>
      {option.displayName.charAt(0)}
    </span>
  );
}
