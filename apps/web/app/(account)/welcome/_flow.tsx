'use client';

import { useEffect, useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/components/i18n-provider';
import { completeOnboardingAction, skipOnboardingAction } from '@/lib/actions/onboarding';
import { avatarAt } from '@/lib/img';
import { useTheme } from '@/components/theme-provider';
import { readAnonFollows, removeAnonFollows } from '@/lib/favorites/anon-follows';
import {
  filterOnboardingChannels,
  MAX_ONBOARDING_FOLLOWS,
  onboardingDestination,
} from '@/lib/onboarding';

export interface ChannelOption {
  id: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
  accentColor: string | null;
  aliases: string[] | null;
}

interface Initial {
  oshiChannelId: string | null;
  displayName: string;
}

export function WelcomeFlow({
  channels,
  nextUrl,
  initial,
}: {
  channels: ChannelOption[];
  nextUrl: string;
  initial: Initial;
}) {
  const router = useRouter();
  const { t } = useI18n();
  const { adoptAccent } = useTheme();
  const initialOshiIsVisible = channels.some((channel) => channel.id === initial.oshiChannelId);
  const [query, setQuery] = useState('');
  const [followIds, setFollowIds] = useState<string[]>(
    initialOshiIsVisible && initial.oshiChannelId ? [initial.oshiChannelId] : [],
  );
  const [oshiId, setOshiId] = useState<string | null>(
    initialOshiIsVisible ? initial.oshiChannelId : null,
  );
  const [importedCount, setImportedCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  // Pre-select any local follows the visitor accumulated while signed out so
  // signing up carries them straight into their account.
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const validChannelIds = new Set(channels.map((c) => c.id));
      const local = readAnonFollows().filter((id) => validChannelIds.has(id));
      if (local.length === 0) return;
      setFollowIds((prev) => {
        const merged = [...prev];
        let added = 0;
        for (const id of local) {
          if (merged.length >= MAX_ONBOARDING_FOLLOWS) break;
          if (!merged.includes(id)) {
            merged.push(id);
            added += 1;
          }
        }
        if (added > 0) setImportedCount(added);
        return merged;
      });
      setOshiId((prev) => prev ?? local[0] ?? null);
    });
    return () => {
      active = false;
    };
  }, [channels]);

  const followSet = useMemo(() => new Set(followIds), [followIds]);
  const selectedChannels = useMemo(
    () => followIds.flatMap((id) => {
      const channel = channels.find((candidate) => candidate.id === id);
      return channel ? [channel] : [];
    }),
    [channels, followIds],
  );
  const filtered = useMemo(
    () => filterOnboardingChannels(channels, query),
    [channels, query],
  );

  function toggleFollow(channelId: string) {
    if (followSet.has(channelId)) {
      const next = followIds.filter((id) => id !== channelId);
      setFollowIds(next);
      if (oshiId === channelId) setOshiId(next[0] ?? null);
      return;
    }
    if (followIds.length >= MAX_ONBOARDING_FOLLOWS) return;
    const next = [...followIds, channelId];
    setFollowIds(next);
    if (next.length === 1) setOshiId(channelId);
  }

  function complete() {
    setError(null);
    startTransition(async () => {
      // Appearance is not a decision here: the server keeps an accent chosen
      // earlier, else adopts the featured channel's colour, and never touches
      // the theme. Both remain editable in Settings.
      const result = await completeOnboardingAction({
        followedChannelIds: followIds,
        oshiChannelId: oshiId,
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      // The action saves every submitted id or none, so drop exactly those
      // from the device. Guest follows that were not imported (over the cap,
      // unticked, or not offered here) stay local rather than being lost.
      removeAnonFollows(followIds);
      // The shared controller paints both tokens and respects any newer
      // Settings preview if this result arrives after navigation.
      adoptAccent(result.data.accentColor);
      router.push(onboardingDestination(nextUrl, followIds.length));
      router.refresh();
    });
  }

  function skip() {
    setError(null);
    startTransition(async () => {
      const result = await skipOnboardingAction();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.push(nextUrl);
      router.refresh();
    });
  }

  return (
    <div className="ts-welcome">
      <header className="ts-welcome-head">
        <p className="ts-welcome-eyebrow">{t('welcome.eyebrow')}</p>
        <h1 className="ts-welcome-title">
          {t('welcome.followTitle', { name: initial.displayName })}
        </h1>
        <p className="ts-welcome-sub">{t('welcome.followSub')}</p>
        {importedCount > 0 && (
          <p className="ts-welcome-settingshint" role="status">
            {t('welcome.importedLocalFollows', { count: importedCount })}
          </p>
        )}
      </header>

      <section className="ts-welcome-step">
        <div className="ts-welcome-searchrow">
          <input
            type="search"
            placeholder={t('welcome.searchPlaceholder')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="ts-welcome-search"
            aria-label={t('welcome.searchAria')}
          />
          <span className="ts-welcome-count" aria-live="polite">
            {t('welcome.selectedCount', {
              count: followIds.length,
              max: MAX_ONBOARDING_FOLLOWS,
            })}
          </span>
        </div>

        {channels.length === 0 ? (
          <p className="ts-welcome-empty">{t('welcome.noChannels')}</p>
        ) : (
          <div className="ts-welcome-grid" role="group" aria-label={t('welcome.followAria')}>
            {filtered.map((channel) => {
              const selected = followSet.has(channel.id);
              const selectionFull = followIds.length >= MAX_ONBOARDING_FOLLOWS;
              const avatar = avatarAt(channel.avatarUrl, 56);
              return (
                <button
                  key={channel.id}
                  type="button"
                  role="checkbox"
                  aria-checked={selected}
                  onClick={() => toggleFollow(channel.id)}
                  disabled={!selected && selectionFull}
                  className="ts-welcome-card"
                  data-selected={selected ? 'true' : undefined}
                >
                  {avatar ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={avatar}
                      alt=""
                      className="ts-welcome-card__avatar"
                      loading="lazy"
                      referrerPolicy="no-referrer"
                    />
                  ) : (
                    <span className="ts-welcome-card__avatar ts-welcome-card__avatar--empty" aria-hidden>
                      {channel.displayName.charAt(0)}
                    </span>
                  )}
                  <span className="ts-welcome-card__name" title={channel.displayName}>
                    {channel.displayName}
                  </span>
                  {selected && <span className="ts-welcome-card__check" aria-hidden>✓</span>}
                </button>
              );
            })}
            {filtered.length === 0 && (
              <p className="ts-welcome-empty">{t('welcome.noResults')}</p>
            )}
          </div>
        )}

        {selectedChannels.length > 0 && (
          <div className="ts-welcome-featured">
            <label htmlFor="welcome-oshi" className="ts-welcome-featured__label">
              {t('welcome.featuredLabel')}
            </label>
            <select
              id="welcome-oshi"
              value={oshiId ?? ''}
              onChange={(event) => setOshiId(event.target.value || null)}
              className="ts-welcome-featured__select"
            >
              <option value="">{t('welcome.featuredNone')}</option>
              {selectedChannels.map((channel) => (
                <option key={channel.id} value={channel.id}>
                  {channel.displayName}
                </option>
              ))}
            </select>
            <p className="ts-welcome-featured__hint">{t('welcome.featuredHint')}</p>
          </div>
        )}

        <p className="ts-welcome-settingshint">{t('welcome.settingsHint')}</p>
        {error && <p className="ts-welcome-error">{error}</p>}

        <footer className="ts-welcome-actions">
          <button type="button" className="ts-button-ghost" onClick={skip} disabled={pending}>
            {t('welcome.skipSetup')}
          </button>
          <button type="button" className="ts-button-primary" onClick={complete} disabled={pending}>
            {pending
              ? t('welcome.saving')
              : followIds.length > 0
                ? t('welcome.completeWithFollows', { count: followIds.length })
                : t('welcome.completeWithoutFollows')}
          </button>
        </footer>
      </section>
    </div>
  );
}
