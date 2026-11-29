'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChatActivity } from '@/components/chat-activity';
import { Icon } from '@/components/console/icon';
import { FilterSelect, type SelectOption } from '@/components/filter-select';
import { useI18n } from '@/components/i18n-provider';
import { useUrlHashState } from '@/lib/use-url-hash-state';
import {
  chatActivityPath,
  filterAndSortChatActivity,
  type ChatActivitySortKey,
} from '@/lib/chat/activity-controls';
import type {
  ChatActivityEntry,
  ChatActivityLogView,
  PublicChatActivityScope,
} from '@/lib/chat/activity-shared';
import type { TranslationKey } from '@/lib/i18n';

interface Props {
  initialSlug: string | null;
}

type RailState =
  | { status: 'loading'; entries: null }
  | { status: 'error'; entries: null }
  | {
      status: 'ready';
      entries: ChatActivityEntry[];
      initialLog: ChatActivityLogView | null;
    };

interface RailPayload {
  channels: ChatActivityEntry[];
  initialLog: ChatActivityLogView | null;
}

const railRequests = new Map<string, Promise<RailPayload>>();
const logRequests = new Map<string, Promise<ChatActivityLogView | null>>();

function activityHref(
  params: { initial?: string | null; slug?: string },
  scope: PublicChatActivityScope,
): string {
  const search = new URLSearchParams();
  if (params.initial) search.set('initial', params.initial);
  if (params.slug) search.set('slug', params.slug);
  if (scope === 'own') search.set('scope', 'own');
  const query = search.toString();
  return query ? `/api/chat/activity?${query}` : '/api/chat/activity';
}

function fetchRail(
  initialSlug: string | null,
  scope: PublicChatActivityScope,
): Promise<RailPayload> {
  const key = `${scope}:${initialSlug ?? ''}`;
  const existing = railRequests.get(key);
  if (existing) return existing;

  const request = fetch(activityHref({ initial: initialSlug }, scope), {
    headers: { Accept: 'application/json' },
  })
    .then(async (response) => {
      if (!response.ok) throw new Error(`activity rail: ${response.status}`);
      return await response.json() as RailPayload;
    })
    .catch((error: unknown) => {
      railRequests.delete(key);
      throw error;
    });
  railRequests.set(key, request);
  return request;
}

function fetchLog(
  entry: ChatActivityEntry,
  scope: PublicChatActivityScope,
): Promise<ChatActivityLogView | null> {
  const key = `${scope}:${entry.slug}`;
  const existing = logRequests.get(key);
  if (existing) return existing;

  const request = fetch(activityHref({ slug: entry.slug }, scope), {
    headers: { Accept: 'application/json' },
  })
    .then(async (response) => {
      if (!response.ok) return null;
      const body = await response.json() as { log: ChatActivityLogView };
      return body.log;
    })
    .then((log) => {
      if (!log) logRequests.delete(key);
      return log;
    })
    .catch(() => {
      logRequests.delete(key);
      return null;
    });
  logRequests.set(key, request);
  return request;
}

function paneCopy(scope: PublicChatActivityScope): {
  title: TranslationKey;
  empty: TranslationKey;
} {
  switch (scope) {
    case 'own':
      return {
        title: 'channels.chatActivityPaneTitleOwn',
        empty: 'channels.chatActivityNoRecentOwn',
      };
    case 'others':
      return {
        title: 'favorites.chatActivityPaneTitle',
        empty: 'favorites.chatActivityNoRecent',
      };
    default: {
      const _exhaustive: never = scope;
      return _exhaustive;
    }
  }
}

export function PublicChatActivity({ initialSlug }: Props) {
  const { t, locale } = useI18n();
  const [scope, setScope] = useState<PublicChatActivityScope>('others');
  const [rail, setRail] = useState<RailState>({ status: 'loading', entries: null });
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<ChatActivitySortKey>('recent');
  // Bumped only by the Retry button: one more rail request per click.
  const [attempt, setAttempt] = useState(0);
  // Scope lives in the URL fragment; the selected member in the path (below).
  // The rail waits for the restore so a `#scope=own` link fetches once.
  const restored = useUrlHashState({ scope: scope === 'own' ? 'own' : null }, (params) => {
    if (params.get('scope') === 'own') setScope('own');
  });
  const selectEntry = useCallback((entry: ChatActivityEntry) => {
    const { pathname, search: query, hash } = window.location;
    const path = chatActivityPath(pathname, entry.slug);
    if (path !== pathname) window.history.replaceState(window.history.state, '', `${path}${query}${hash}`);
  }, []);

  const collator = useMemo(() => new Intl.Collator(locale), [locale]);
  const sortOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'recent', label: t('channels.chatActivitySortRecent') },
      { value: 'messages', label: t('channels.chatActivitySortMessages') },
      { value: 'name', label: t('channels.sortName') },
    ],
    [t],
  );
  const copy = paneCopy(scope);
  const visibleEntries = useMemo(
    () => rail.status === 'ready'
      ? filterAndSortChatActivity(rail.entries, search, sort, collator)
      : [],
    [collator, rail, search, sort],
  );

  useEffect(() => {
    if (!restored) return;
    let cancelled = false;
    setRail({ status: 'loading', entries: null });
    void fetchRail(initialSlug, scope)
      .then(({ channels, initialLog }) => {
        if (!cancelled) {
          setRail({ status: 'ready', entries: channels, initialLog });
        }
      })
      .catch(() => {
        if (!cancelled) setRail({ status: 'error', entries: null });
      });
    return () => {
      cancelled = true;
    };
  }, [initialSlug, scope, restored, attempt]);

  const loadLog = useCallback(
    (entry: ChatActivityEntry) => fetchLog(entry, scope),
    [scope],
  );

  return (
    <div className="ts-chat-activity">
      <div className="ts-cw-toolbar">
        <div className="ts-cw-chips" role="group" aria-label={t('channels.chatActivityScopeAria')}>
          <ScopeChip
            label={t('channels.chatActivityScopeOthers')}
            pressed={scope === 'others'}
            onClick={() => setScope('others')}
          />
          <ScopeChip
            label={t('channels.chatActivityScopeOwn')}
            pressed={scope === 'own'}
            onClick={() => setScope('own')}
          />
        </div>
        {search.trim() && rail.status === 'ready' && (
          <span className="ts-cw-toolbar__count" aria-live="polite">
            {t('channels.summary', {
              filtered: visibleEntries.length,
              total: rail.entries.length,
            })}
          </span>
        )}
        <span className="ts-cw-toolbar__spacer" />
        <FilterSelect
          label={t('channels.sort')}
          ariaLabel={t('channels.sortAria')}
          value={sort}
          defaultValue="recent"
          options={sortOptions}
          onSelect={(value) => setSort(value as ChatActivitySortKey)}
        />
        <div className="ts-cw-search">
          <span className="ts-cw-search__icon" aria-hidden>
            <Icon name="search" size={15} stroke={2} />
          </span>
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('channels.searchPlaceholder')}
            className="ts-search-input"
            aria-label={t('channels.searchAria')}
          />
        </div>
      </div>

      {rail.status === 'loading' ? (
        <p className="ts-chat-activity-state">{t('channels.chatActivityLoading')}</p>
      ) : rail.status === 'error' ? (
        <div className="ts-chat-activity-state" role="alert">
          <p>{t('channels.chatActivityLoadFailed')}</p>
          <button type="button" className="ts-cw-clear" onClick={() => setAttempt((n) => n + 1)}>
            {t('channels.chatActivityRetry')}
          </button>
        </div>
      ) : rail.entries.length === 0 ? (
        <p className="ts-chat-activity-state">{t('channels.chatActivityEmpty')}</p>
      ) : visibleEntries.length === 0 ? (
        <div className="ts-cs-empty">
          <Icon name="search" size={26} stroke={1.4} />
          <span>{t('channels.noResultsFor', { query: search.trim() })}</span>
          <small className="ts-cw-empty__hint">{t('channels.searchScope')}</small>
          <button type="button" className="ts-cw-clear" onClick={() => setSearch('')}>
            <Icon name="x" size={12} />
            {t('channels.clearFilters')}
          </button>
        </div>
      ) : (
        <ChatActivity
          key={`${scope}:${initialSlug ?? 'default'}`}
          entries={visibleEntries}
          selectionEntries={rail.entries}
          initialLog={rail.initialLog}
          initialSlug={initialSlug}
          loadLog={loadLog}
          paneTitleKey={copy.title}
          noRecentKey={copy.empty}
          onSelect={selectEntry}
        />
      )}
    </div>
  );
}

function ScopeChip({
  label,
  pressed,
  onClick,
}: {
  label: string;
  pressed: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`ts-cw-chip${pressed ? ' is-on' : ''}`}
      aria-pressed={pressed}
      onClick={onClick}
    >
      {label}
    </button>
  );
}
