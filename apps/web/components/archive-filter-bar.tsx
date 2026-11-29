'use client';

import Link from 'next/link';
import type { TranslationKey } from '@/lib/i18n';
import { useRouter } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { avatarAt } from '@/lib/img';
import {
  ARCHIVE_DURATIONS,
  ARCHIVE_DURATION_LABELS,
  ARCHIVE_FLAGS,
  ARCHIVE_FLAG_LABELS,
  ARCHIVE_RANGES,
  ARCHIVE_RANGE_LABELS,
  ARCHIVE_SORTS,
  ARCHIVE_SORT_LABELS,
  ARCHIVE_PLATFORM_NAMES,
  CLEAR_ARCHIVE_TIME,
  type ArchiveFacet,
  type ArchiveFacetSpec,
  type ArchiveGameOption,
  archiveTokenLabel,
  buildArchiveHref,
  clearArchiveFilters,
  describeArchiveTime,
  listArchiveTokens,
  toggleArchiveValue,
  withArchiveFilter,
  type ArchiveFilterState,
  type CategoryFacetCounts,
  type CategoryFacetMember,
} from '@/lib/streams/archive-filters';

/**
 * Option lists and counts for the facets a surface declares.
 *
 * Every group is optional, and a group that is absent renders its options
 * WITHOUT numbers rather than with zeros. That matters: the archive surfaces
 * have a cached cross-tab to count from, the feed surfaces do not, and
 * inventing a 0 for them would be worse than saying nothing.
 */
interface ArchiveFacetData extends Partial<Omit<CategoryFacetCounts, 'years'>> {
  years?: { year: number; count?: number }[];
  /**
   * Categories for the `game` facet. A `count` is shown when present and the
   * option renders bare when it is not — the feed surfaces hand over the
   * curated list with no numbers, the archive hands over a counted top-N.
   */
  games?: readonly ArchiveGameOption[];
  /** False when `members` carries no meaningful counts (a follow list). */
  membersCounted?: boolean;
}

interface Props {
  /** Path the bar lives on, e.g. `/category`. */
  basePath: string;
  /** Params that identify the page rather than the filter. */
  extraParams?: Record<string, string | undefined>;
  state: ArchiveFilterState;
  /** Which facets this surface offers, and in what order. */
  spec: ArchiveFacetSpec;
  facets?: ArchiveFacetData;
  sortLabels?: Partial<Record<'new' | 'old' | 'long', TranslationKey>>;
  /** Surface-specific URL defaults, also used by custom dates and token removal. */
  buildHref?: (state: ArchiveFilterState) => string;
  additionalFilters?: {
    id: string;
    label: string;
    value: string;
    clearHref?: string;
    options: { label: string; href: string; selected: boolean }[];
  }[];
  clearHref?: string;
  actions?: ReactNode;
}

type Formatter = (n: number) => string;

/**
 * Archive filter bar — one row of dropdown triggers, each labelled with what
 * it currently holds, over a row of removable condition tokens.
 *
 * Every option is a real `<Link>`, so a filtered archive is shareable,
 * right-click-openable and rendered by the server. Only the open/closed state
 * of the dropdowns is client-side. Left-clicks are intercepted and wrapped in
 * `useTransition` for the same reason `<FeedFilters>` does it: without it the
 * page sits visibly frozen for the ~300-500ms the server needs to re-query,
 * with no sign the click landed.
 *
 * The counts inside the dropdowns describe the whole collection, not the
 * current intersection — see `archiveFacetCounts` in lib/streams/queries.ts.
 */
export function ArchiveFilterBar({ basePath, extraParams, state, spec, facets = {}, sortLabels = {}, buildHref, additionalFilters = [], clearHref, actions }: Props) {
  const { t, locale } = useI18n();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const fmt = useMemo<Formatter>(() => {
    const nf = new Intl.NumberFormat(locale);
    return (n: number) => nf.format(n);
  }, [locale]);

  const href = useCallback(
    (next: ArchiveFilterState) => buildHref ? buildHref(next) : buildArchiveHref(basePath, next, extraParams),
    [basePath, extraParams, buildHref],
  );
  const patch = useCallback(
    (p: Partial<ArchiveFilterState>) => href(withArchiveFilter(state, p)),
    [href, state],
  );

  // Close on outside click and on Escape — a dropdown that only closes by
  // picking something traps the pointer over the results it's covering.
  useEffect(() => {
    if (open === null) return;
    const onDown = (e: globalThis.MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    // Leave cmd/ctrl/shift-click alone so "open in new tab" still works.
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const anchor = (e.target as HTMLElement).closest('a');
    if (!anchor || !anchor.href || anchor.target === '_blank') return;
    const url = new URL(anchor.href);
    if (url.origin !== window.location.origin) return;
    e.preventDefault();
    setOpen(null);
    startTransition(() => router.push(url.pathname + url.search));
  };

  const tokens = listArchiveTokens(state);
  const timeValue = describeArchiveTime(state, t);
  const moreCount = state.durations.length + state.flags.length;
  const has = (f: ArchiveFacet) => spec.facets.indexOf(f) >= 0;
  // A count of `undefined` renders the option bare. Only a real number shows.
  const num = (n: number | null | undefined) => (n === null || n === undefined ? undefined : fmt(n));
  const members = facets.members ?? [];
  const showMemberCounts = facets.membersCounted !== false;

  return (
    <div
      ref={rootRef}
      className="ts-afb"
      aria-label={t('filter.barAria')}
      onClick={onClick}
      data-pending={pending ? '' : undefined}
    >
      <div className="ts-afb__bar">
        {has('game') && (
          <CategoryDropdown
            state={state}
            games={facets.games ?? []}
            total={num(facets.total)}
            patch={patch}
            open={open}
            setOpen={setOpen}
            fmt={fmt}
          />
        )}

        {has('time') && (
        <Dropdown
          id="time"
          label={t('filter.timeLabel')}
          value={timeValue ?? t('common.all')}
          isSet={timeValue !== null}
          open={open}
          setOpen={setOpen}
        >
          <Radio
            href={patch(CLEAR_ARCHIVE_TIME)}
            on={timeValue === null}
            label={t('common.all')}
            count={num(facets.total)}
          />
          {ARCHIVE_RANGES.map((r) => (
            <Radio
              key={r}
              href={patch({ ...CLEAR_ARCHIVE_TIME, range: r })}
              on={state.range === r}
              label={t(ARCHIVE_RANGE_LABELS[r])}
              count={num(facets.ranges?.[r])}
            />
          ))}
          {(facets.years ?? []).length > 0 && <GroupHead>{t('filter.byYear')}</GroupHead>}
          {(facets.years ?? []).map(({ year, count }) => (
            <Radio
              key={year}
              href={patch({ ...CLEAR_ARCHIVE_TIME, year })}
              on={state.year === year}
              label={t('filter.year', { year })}
              count={num(count)}
            />
          ))}
          <CustomRange state={state} href={href} />
        </Dropdown>
        )}

        {has('platform') && (
        <Dropdown
          id="platform"
          label={t('channels.platform')}
          value={state.platform ? ARCHIVE_PLATFORM_NAMES[state.platform] : t('common.all')}
          isSet={state.platform !== null}
          open={open}
          setOpen={setOpen}
        >
          {(['youtube', 'twitch'] as const).map((p) => (
            <Check
              key={p}
              href={patch({ platform: state.platform === p ? null : p })}
              on={state.platform === p}
              label={ARCHIVE_PLATFORM_NAMES[p]}
              count={num(facets.platforms?.[p])}
              icon={<Icon name={p} size={13} />}
            />
          ))}
        </Dropdown>
        )}

        {has('member') && (
          <MemberDropdown
            state={state}
            members={members}
            showCounts={showMemberCounts}
            patch={patch}
            open={open}
            setOpen={setOpen}
            fmt={fmt}
          />
        )}

        {has('branch') && (
        <Dropdown
          id="branch"
          label={t('filter.branchAria')}
          value={
            state.branch
              ? t(state.branch === 'JP' ? 'filter.branchJp' : 'filter.branchEn')
              : t('common.all')
          }
          isSet={state.branch !== null}
          open={open}
          setOpen={setOpen}
        >
          {(['JP', 'EN'] as const).map((b) => (
            <Check
              key={b}
              href={patch({ branch: state.branch === b ? null : b })}
              on={state.branch === b}
              label={t(b === 'JP' ? 'filter.branchJp' : 'filter.branchEn')}
              count={num(facets.branches?.[b])}
            />
          ))}
        </Dropdown>
        )}

        {(has('dur') || has('flag')) && (
        <Dropdown
          id="more"
          label={t(has('flag') ? 'filter.moreLabel' : 'filter.durGroup')}
          value={has('flag') ? t('filter.moreValue') : state.durations.length ? state.durations.map((d) => t(ARCHIVE_DURATION_LABELS[d])).join(' · ') : t('common.all')}
          isSet={moreCount > 0}
          badge={moreCount > 0 ? String(moreCount) : undefined}
          align="right"
          open={open}
          setOpen={setOpen}
        >
          {has('dur') && <GroupHead>{t('filter.durGroup')}</GroupHead>}
          {has('dur') && ARCHIVE_DURATIONS.map((d) => (
            <Check
              key={d}
              href={patch({
                durations: toggleArchiveValue(state.durations, d, ARCHIVE_DURATIONS),
              })}
              on={state.durations.includes(d)}
              label={t(ARCHIVE_DURATION_LABELS[d])}
              count={num(facets.durations?.[d])}
            />
          ))}
          {has('flag') && <GroupHead>{t('filter.flagGroup')}</GroupHead>}
          {has('flag') && ARCHIVE_FLAGS.map((f) => (
            <Check
              key={f}
              href={patch({ flags: toggleArchiveValue(state.flags, f, ARCHIVE_FLAGS) })}
              on={state.flags.includes(f)}
              label={t(ARCHIVE_FLAG_LABELS[f])}
              // null = not counted, which is not the same as zero. Render the
              // option bare rather than a number we know is wrong.
              count={num(facets.flags?.[f])}
            />
          ))}
        </Dropdown>
        )}

        {additionalFilters.map((filter) => (
          <Dropdown key={filter.id} id={filter.id} label={filter.label} value={filter.value}
            isSet={Boolean(filter.clearHref)} open={open} setOpen={setOpen}>
            {filter.options.map((option) => (
              <Radio key={option.href} href={option.href} on={option.selected} label={option.label} />
            ))}
          </Dropdown>
        ))}
        <div className="ts-afb__spacer" />
        {actions}

        {has('sort') && (
        <Dropdown
          id="sort"
          label={t('filter.sortLabel')}
          value={t(sortLabels[state.sort] ?? ARCHIVE_SORT_LABELS[state.sort])}
          isSet={false}
          align="right"
          open={open}
          setOpen={setOpen}
        >
          {ARCHIVE_SORTS.map((s) => (
            <Radio
              key={s}
              href={patch({ sort: s })}
              on={state.sort === s}
              label={t(sortLabels[s] ?? ARCHIVE_SORT_LABELS[s])}
            />
          ))}
        </Dropdown>
        )}
      </div>

      {(tokens.length > 0 || additionalFilters.some((filter) => filter.clearHref)) && (
        <div className="ts-afb__tokens">
          <span className="ts-afb__tokens-label">{t('filter.applied')}</span>
          {tokens.map((token) => {
            const label = archiveTokenLabel(token, members, t, facets.games);
            return (
              <span key={token.id} className="ts-afb__token">
                {label}
                <Link
                  href={href(token.without)}
                  prefetch={false}
                  className="ts-afb__token-x"
                  aria-label={t('filter.removeAria', { name: label })}
                >
                  <Icon name="x" size={10} />
                </Link>
              </span>
            );
          })}
          {additionalFilters.filter((filter) => filter.clearHref).map((filter) => (
            <span key={filter.id} className="ts-afb__token">
              {filter.value}
              <Link href={filter.clearHref!} prefetch={false} className="ts-afb__token-x"
                aria-label={t('filter.removeAria', { name: filter.value })}>
                <Icon name="x" size={10} />
              </Link>
            </span>
          ))}
          <Link
            href={clearHref ?? href(clearArchiveFilters(state))}
            prefetch={false}
            className="ts-afb__clear"
          >
            {t('filter.clearAllShort')}
          </Link>
        </div>
      )}
    </div>
  );
}

interface DropdownProps {
  id: string;
  label: string;
  value: string;
  isSet: boolean;
  badge?: string;
  align?: 'left' | 'right';
  open: string | null;
  setOpen: (id: string | null) => void;
  children: ReactNode;
}

function Dropdown({
  id,
  label,
  value,
  isSet,
  badge,
  align = 'left',
  open,
  setOpen,
  children,
}: DropdownProps) {
  const panelId = `${useId()}-${id}`;
  const isOpen = open === id;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef(false);
  // The panel unmounts on close. When it held focus — a keyboard user typing
  // in the member or category search box and pressing Escape — focus falls
  // to <body> and the next Tab starts from the top of the document. Hand it
  // back to the trigger, but only when this dropdown closed to nothing
  // (`open === null`): opening a sibling must not steal focus from it.
  useLayoutEffect(() => {
    if (wasOpen.current && !isOpen && open === null) {
      const el = document.activeElement;
      if (el === null || el === document.body) triggerRef.current?.focus();
    }
    wasOpen.current = isOpen;
  }, [isOpen, open]);
  return (
    <div className="ts-afb__anchor">
      <button
        ref={triggerRef}
        type="button"
        className={`ts-afb__trigger${isSet ? ' is-set' : ''}${isOpen ? ' is-open' : ''}`}
        aria-expanded={isOpen}
        aria-haspopup="true"
        aria-controls={isOpen ? panelId : undefined}
        onClick={() => setOpen(isOpen ? null : id)}
      >
        <span className="ts-afb__trigger-key">{label}</span>
        <span className="ts-afb__trigger-value">{value}</span>
        {badge && <span className="ts-afb__trigger-badge">{badge}</span>}
        <Icon name="chevD" size={9} />
      </button>
      {isOpen && (
        <div id={panelId} className={`ts-afb__panel${align === 'right' ? ' is-right' : ''}`}>
          {children}
        </div>
      )}
    </div>
  );
}

function GroupHead({ children }: { children: ReactNode }) {
  return <div className="ts-afb__group">{children}</div>;
}

interface OptionProps {
  href: string;
  on: boolean;
  label: string;
  count?: string;
  icon?: ReactNode;
}

/** Single-choice option — the time window and the sort order. */
function Radio({ href, on, label, count }: OptionProps) {
  return (
    <Link
      href={href}
      prefetch={false}
      className={`ts-afb__opt${on ? ' is-on' : ''}`}
      aria-current={on ? 'true' : undefined}
    >
      <span className="ts-afb__box is-radio">{on && <Icon name="check" size={9} />}</span>
      <span className="ts-afb__opt-label">{label}</span>
      {count !== undefined && <span className="ts-afb__opt-count">{count}</span>}
    </Link>
  );
}

/** Toggle option — clicking a selected one removes it. */
function Check({ href, on, label, count, icon }: OptionProps) {
  return (
    <Link
      href={href}
      prefetch={false}
      className={`ts-afb__opt${on ? ' is-on' : ''}`}
      aria-current={on ? 'true' : undefined}
    >
      <span className="ts-afb__box">{on && <Icon name="check" size={9} />}</span>
      {icon}
      <span className="ts-afb__opt-label">{label}</span>
      {count !== undefined && <span className="ts-afb__opt-count">{count}</span>}
    </Link>
  );
}

/**
 * Member picker. The roster is already on the page, so the search box filters
 * it in the browser — the same reason the command palette's channel index is
 * client-side rather than a query per keystroke.
 */
function MemberDropdown({
  state,
  members,
  showCounts,
  patch,
  open,
  setOpen,
  fmt,
}: {
  state: ArchiveFilterState;
  members: readonly CategoryFacetMember[];
  showCounts: boolean;
  patch: (p: Partial<ArchiveFilterState>) => string;
  open: string | null;
  setOpen: (id: string | null) => void;
  fmt: Formatter;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? members.filter(
        (m) => m.displayName.toLowerCase().includes(needle) || m.slug.includes(needle),
      )
    : members;

  const [onlySlug] = state.members;
  const value =
    onlySlug === undefined
      ? t('common.all')
      : state.members.length === 1
        ? (members.find((m) => m.slug === onlySlug)?.displayName ?? onlySlug)
        : t('filter.memberCount', { count: state.members.length });

  return (
    <Dropdown
      id="member"
      label={t('filter.memberLabel')}
      value={value}
      isSet={state.members.length > 0}
      open={open}
      setOpen={setOpen}
    >
      <div className="ts-afb__search">
        <Icon name="search" size={12} />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('filter.memberSearch')}
          aria-label={t('filter.memberSearch')}
        />
      </div>
      {shown.map((m) => {
        // 19px circle at 2× DPR — without this the picker pulls the 800px
        // YouTube avatar for every member on the roster.
        const avatar = avatarAt(m.avatarUrl, 38);
        return (
        <Check
          key={m.slug}
          href={patch({
            members: state.members.includes(m.slug)
              ? state.members.filter((s) => s !== m.slug)
              : [...state.members, m.slug],
          })}
          on={state.members.includes(m.slug)}
          label={m.displayName}
          count={showCounts ? fmt(m.count) : undefined}
          icon={
            avatar ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={avatar}
                alt=""
                className="ts-afb__avatar"
                loading="lazy"
                decoding="async"
                referrerPolicy="no-referrer"
              />
            ) : (
              <span className="ts-afb__avatar ts-afb__avatar--empty" aria-hidden />
            )
          }
        />
        );
      })}
    </Dropdown>
  );
}

/**
 * Category picker. The page hands down a bounded list — the type vocabulary
 * plus the archive's top titles — so, as with the member picker, the search
 * box filters it in the browser rather than querying per keystroke. The long
 * tail lives on `/category`; the footer link is how a viewer reaches it.
 */
function CategoryDropdown({
  state,
  games,
  total,
  patch,
  open,
  setOpen,
  fmt,
}: {
  state: ArchiveFilterState;
  games: readonly ArchiveGameOption[];
  /** Whole-surface total for the "All" row. Shown only when the options
   *  themselves carry counts, so a number never sits over a bare list. */
  total?: string;
  patch: (p: Partial<ArchiveFilterState>) => string;
  open: string | null;
  setOpen: (id: string | null) => void;
  fmt: Formatter;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const selected = state.game;

  // The active category leads the list, and is added when the page's top-N
  // left it out — a deep-linked `?game=` for a rare title must still show as
  // selected rather than vanish from its own picker.
  const options = useMemo(() => {
    if (selected === null) return games;
    const current = games.find((g) => g.value === selected);
    if (!current) return [{ value: selected, label: selected }, ...games];
    return [current, ...games.filter((g) => g !== current)];
  }, [games, selected]);

  const needle = query.trim().toLowerCase();
  const shown = needle
    ? options.filter(
        (g) =>
          g.label.toLowerCase().includes(needle) || g.value.toLowerCase().includes(needle),
      )
    : options;
  const counted = games.some((g) => g.count !== undefined);
  const value =
    selected === null
      ? t('common.all')
      : (games.find((g) => g.value === selected)?.label ?? selected);

  return (
    <Dropdown
      id="game"
      label={t('filter.categoryLabel')}
      value={value}
      isSet={selected !== null}
      open={open}
      setOpen={setOpen}
    >
      <div className="ts-afb__search">
        <Icon name="search" size={12} />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('filter.categorySearch')}
          aria-label={t('filter.categorySearch')}
        />
      </div>
      <Radio
        href={patch({ game: null })}
        on={selected === null}
        label={t('common.all')}
        count={counted ? total : undefined}
      />
      {shown.map((g) => (
        <Radio
          key={g.value}
          href={patch({ game: selected === g.value ? null : g.value })}
          on={selected === g.value}
          label={g.label}
          count={g.count === undefined ? undefined : fmt(g.count)}
        />
      ))}
      <Link href="/category" prefetch={false} className="ts-afb__foot">
        {t('filter.categoryAll')} →
      </Link>
    </Dropdown>
  );
}

/**
 * Custom start/end dates. Two native date inputs plus an explicit apply —
 * unlike every other control here, a half-typed range isn't a URL worth
 * navigating to, so this one waits for the viewer to say when it's complete.
 */
function CustomRange({
  state,
  href,
}: {
  state: ArchiveFilterState;
  href: (state: ArchiveFilterState) => string;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const [from, setFrom] = useState(state.from ?? '');
  const [to, setTo] = useState(state.to ?? '');
  const valid = from !== '' && to !== '' && from <= to;

  return (
    <div className="ts-afb__custom">
      <div className="ts-afb__group">{t('filter.customRange')}</div>
      <div className="ts-afb__custom-row">
        <input
          type="date"
          value={from}
          max={to || undefined}
          onChange={(e) => setFrom(e.target.value)}
          aria-label={t('filter.customFrom')}
        />
        <span aria-hidden>→</span>
        <input
          type="date"
          value={to}
          min={from || undefined}
          onChange={(e) => setTo(e.target.value)}
          aria-label={t('filter.customTo')}
        />
      </div>
      <button
        type="button"
        className="ts-afb__apply"
        disabled={!valid}
        onClick={() => {
          if (!valid) return;
          router.push(
            href(withArchiveFilter(state, { ...CLEAR_ARCHIVE_TIME, from, to })),
          );
        }}
      >
        {t('filter.customApply')}
      </button>
    </div>
  );
}
