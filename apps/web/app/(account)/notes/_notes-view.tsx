'use client';

/**
 * /notes — stream-card view.
 *
 * One card per stream, thumbnail forward: you remember the stream you were
 * watching long before you remember the timestamp you wrote at. A card shows
 * its three most recent notes and expands in place to the full list.
 *
 * Search is client-side on purpose. `listMyNotes` caps at 200 rows, so the
 * whole set is already in memory — filtering here is instant and costs no
 * round-trip. If that cap ever turns into real pagination this moves to the
 * server and becomes a `?q=` param.
 *
 * The search field renders into the shell's `headerRight` slot and the
 * summary into `sub`, which is why query state lives in a provider wrapping
 * `ConsolePageShell` rather than inside the board.
 */

import {
  createContext,
  useCallback,
  useContext,
  useDeferredValue,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { useI18n } from '@/components/i18n-provider';
import { LocalTime } from '@/components/local-time';
import { Icon } from '@/components/console/icon';
import { DeleteNoteButton } from './_delete-button';
import { formatTimecode } from '@/lib/utils';

/** How many notes a collapsed card shows before offering "N more". */
const COLLAPSED_NOTE_LIMIT = 3;

export interface NoteItem {
  id: string;
  body: string;
  positionSeconds: number | null;
  createdAt: Date;
}

export interface StreamGroup {
  streamId: string;
  title: string;
  thumbnail: string | null;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  status: 'scheduled' | 'live' | 'ended';
  channelSlug: string;
  channelName: string;
  channelAvatar: string | null;
  notes: NoteItem[];
}

interface SearchContextValue {
  query: string;
  setQuery: (q: string) => void;
  /** Groups after filtering; each group's `notes` holds only the matches. */
  results: StreamGroup[];
  noteCount: number;
  streamCount: number;
  /** Whether the user has any notes at all, independent of the query. */
  hasNotes: boolean;
  /** The row cap when the server list hit it (older notes are not shown), else null. */
  capped: number | null;
  /** Hide (or, after a failed delete, restore) one note. */
  setRemoved: (noteId: string, removed: boolean) => void;
  deleteFailed: boolean;
  setDeleteFailed: (failed: boolean) => void;
}

const SearchContext = createContext<SearchContextValue | null>(null);

function useNotesSearch(): SearchContextValue {
  const ctx = useContext(SearchContext);
  if (!ctx) throw new Error('Notes search components must render inside NotesSearchProvider.');
  return ctx;
}

export function NotesSearchProvider({
  groups: allGroups,
  capped = null,
  children,
}: {
  groups: StreamGroup[];
  capped?: number | null;
  children: ReactNode;
}) {
  const [query, setQuery] = useState('');
  // Deleted notes leave the board at once (and their card with them when it
  // empties); a failed delete puts the note back.
  const [removed, setRemovedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [deleteFailed, setDeleteFailed] = useState(false);
  const setRemoved = useCallback((noteId: string, isRemoved: boolean) => {
    setRemovedIds((prev) => {
      const next = new Set(prev);
      if (isRemoved) next.add(noteId);
      else next.delete(noteId);
      return next;
    });
  }, []);
  const groups = useMemo(
    () =>
      removed.size === 0
        ? allGroups
        : allGroups
            .map((g) => ({ ...g, notes: g.notes.filter((n) => !removed.has(n.id)) }))
            .filter((g) => g.notes.length > 0),
    [allGroups, removed],
  );
  // Keep typing responsive on a 200-note set — the filter runs against the
  // deferred value so keystrokes never wait on the re-render.
  const deferred = useDeferredValue(query);

  const value = useMemo<SearchContextValue>(() => {
    const needle = deferred.trim().toLowerCase();
    const results = needle
      ? groups
          .map((g) => ({ ...g, notes: g.notes.filter((n) => n.body.toLowerCase().includes(needle)) }))
          .filter((g) => g.notes.length > 0)
      : groups;
    return {
      query,
      setQuery,
      results,
      noteCount: results.reduce((sum, g) => sum + g.notes.length, 0),
      streamCount: results.length,
      hasNotes: groups.length > 0,
      capped,
      setRemoved,
      deleteFailed,
      setDeleteFailed,
    };
  }, [groups, deferred, query, capped, setRemoved, deleteFailed]);

  return <SearchContext.Provider value={value}>{children}</SearchContext.Provider>;
}

/**
 * The shell hides `.ts-cs-pageheader` below 768px, so the header copy of this
 * field disappears on phones. `inline` renders a second copy above the grid
 * that only shows at that width — same state, since both read the provider.
 */
export function NotesSearchInput({ inline = false }: { inline?: boolean }) {
  const { t } = useI18n();
  const { query, setQuery } = useNotesSearch();
  const active = query.trim().length > 0;

  return (
    <div
      className={`ts-nv-search${inline ? ' ts-nv-search--inline' : ''}${
        active ? ' is-active' : ''
      }`}
    >
      <Icon name="search" size={13} />
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t('notes.searchPlaceholder')}
        aria-label={t('notes.searchPlaceholder')}
      />
      {active && (
        <button
          type="button"
          className="ts-nv-search__clear"
          onClick={() => setQuery('')}
          aria-label={t('notes.searchClear')}
          title={t('notes.searchClear')}
        >
          <Icon name="x" size={11} />
        </button>
      )}
    </div>
  );
}

/**
 * Total count normally; the result summary while a query is active. Renders
 * bare — the shell already wraps `sub` in `.ts-cs-pageheader__sub`.
 */
export function NotesSummary() {
  const { t } = useI18n();
  const { query, noteCount, streamCount } = useNotesSearch();
  const trimmed = query.trim();
  const counts = t('notes.sub', { count: noteCount, streams: streamCount });

  if (!trimmed) return <>{counts}</>;
  return (
    <>
      <strong className="ts-nv-summary__q">「{trimmed}」</strong> · {counts}
    </>
  );
}

export function NotesBoard() {
  const { t } = useI18n();
  const { query, results, hasNotes, capped, deleteFailed } = useNotesSearch();
  const [expanded, setExpanded] = useState<string | null>(null);
  const trimmed = query.trim();

  return (
    <>
      {hasNotes && <NotesSearchInput inline />}
      {deleteFailed && (
        <p className="ts-nv-notice ts-nv-notice--error" role="alert">
          {t('notes.deleteError')}
        </p>
      )}
      {capped != null && <p className="ts-nv-notice">{t('notes.capHint', { count: capped })}</p>}
      {results.length === 0 ? (
        trimmed ? (
          <div className="ts-cs-empty">
            <Icon name="search" size={26} />
            <span>{t('search.noResults', { query: trimmed })}</span>
          </div>
        ) : (
          <div className="ts-cs-empty">
            <Icon name="note" size={26} stroke={1.4} />
            <span>{t('notes.empty')}</span>
            <Link href="/">{t('notes.emptyCta')}</Link>
          </div>
        )
      ) : (
        <div className="ts-nv-grid">
          {results.map((group) => (
            <StreamCard
              key={group.streamId}
              group={group}
              query={trimmed}
              expanded={expanded === group.streamId}
              onToggle={() =>
                setExpanded((cur) => (cur === group.streamId ? null : group.streamId))
              }
            />
          ))}
        </div>
      )}
    </>
  );
}

function StreamCard({
  group,
  query,
  expanded,
  onToggle,
}: {
  group: StreamGroup;
  query: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const { setRemoved, setDeleteFailed } = useNotesSearch();
  const watchHref = `/watch/${group.platform}/${group.platformVideoId}`;
  const statusLabel = t(
    group.status === 'live'
      ? 'notes.statusLive'
      : group.status === 'scheduled'
        ? 'notes.statusUpcoming'
        : 'notes.statusEnded',
  );
  // While searching, every match is already the point of the view — don't
  // hide any of them behind "N more".
  const searching = query.length > 0;
  const visible = expanded || searching ? group.notes : group.notes.slice(0, COLLAPSED_NOTE_LIMIT);
  const hidden = group.notes.length - visible.length;

  const lead = (
    <>
      <Link href={watchHref} className="ts-nv-card__thumb" aria-hidden tabIndex={-1}>
        {group.thumbnail ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={group.thumbnail} alt="" loading="lazy" decoding="async" />
        ) : null}
        <span className={`ts-nv-badge ts-nv-badge--${group.status}`}>{statusLabel}</span>
        <span
          className="ts-nv-card__count"
          title={t('notes.noteCountAria', { count: group.notes.length })}
        >
          <Icon name="check" size={10} />
          {group.notes.length}
        </span>
      </Link>
      <div className="ts-nv-card__body">
        <Link href={watchHref} className="ts-nv-card__title">
          {group.title}
        </Link>
        <div className="ts-nv-card__foot">
          <Link href={`/channel/${group.channelSlug}`} className="ts-nv-card__ch">
            {group.channelAvatar ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={group.channelAvatar} alt="" width={18} height={18} loading="lazy" />
            ) : null}
            <span>{group.channelName}</span>
          </Link>
          <span className="ts-nv-card__date">
            <LocalTime date={group.notes[0]!.createdAt} mode="auto" />
          </span>
        </div>
      </div>
    </>
  );

  if (expanded) {
    return (
      <article className="ts-nv-card ts-nv-card--wide">
        <div className="ts-nv-card__lead">{lead}</div>
        <div className="ts-nv-full">
          <div className="ts-nv-full__head">
            <span>{t('notes.allNotes', { count: group.notes.length })}</span>
            <button type="button" className="ts-nv-collapse" onClick={onToggle}>
              {t('notes.collapse')}
              <Icon name="chevD" size={11} style={{ transform: 'rotate(180deg)' }} />
            </button>
          </div>
          <ul>
            {group.notes.map((note) => (
              <li key={note.id}>
                <TimePill note={note} watchHref={watchHref} />
                <p>{highlight(note.body, query)}</p>
                <LocalTime date={note.createdAt} mode="time" />
                <DeleteNoteButton noteId={note.id} className="ts-nv-del" onRemoved={setRemoved} onFailed={setDeleteFailed} />
              </li>
            ))}
          </ul>
        </div>
      </article>
    );
  }

  return (
    <article className="ts-nv-card">
      {lead}
      <ul className="ts-nv-card__notes">
        {visible.map((note) => (
          <li key={note.id} className="ts-nv-card__note">
            <TimePill note={note} watchHref={watchHref} />
            <p>{highlight(note.body, query)}</p>
            <DeleteNoteButton noteId={note.id} className="ts-nv-del" onRemoved={setRemoved} onFailed={setDeleteFailed} />
          </li>
        ))}
        {hidden > 0 && (
          <li>
            <button type="button" className="ts-nv-card__more" onClick={onToggle}>
              {t('notes.showAll', { count: hidden })}
              <Icon name="chevD" size={11} />
            </button>
          </li>
        )}
      </ul>
    </article>
  );
}

function TimePill({
  note,
  watchHref,
}: {
  note: NoteItem;
  watchHref: string;
}) {
  const { t } = useI18n();
  if (note.positionSeconds == null) {
    return (
      <span className="ts-nv-pill ts-nv-pill--live" title={t('watch.notesLiveBadge')}>
        {t('watch.notesLiveBadge')}
      </span>
    );
  }
  const label = formatTimecode(note.positionSeconds);
  // Both platforms seek. This was YouTube-only because the Twitch player was
  // never on the SEEK_EVENT bus — and the watch page ignored `?t=` outright,
  // so the YouTube links here did nothing either. Both are wired up as of the
  // watch-history work; see `_player.tsx` and `parseStartSeconds`.
  return (
    <Link
      href={`${watchHref}?t=${note.positionSeconds}`}
      className="ts-nv-pill ts-nv-pill--seek"
      title={t('watch.notesSeekTo', { time: label })}
    >
      <Icon name="play" size={7} />
      <span>{label}</span>
    </Link>
  );
}

/** Wrap each case-insensitive occurrence of `query` in a <mark>. */
function highlight(body: string, query: string): ReactNode {
  if (!query) return body;
  const needle = query.toLowerCase();
  const haystack = body.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    if (at > cursor) parts.push(body.slice(cursor, at));
    parts.push(<mark key={`${at}`}>{body.slice(at, at + needle.length)}</mark>);
    cursor = at + needle.length;
    at = haystack.indexOf(needle, cursor);
  }
  if (cursor < body.length) parts.push(body.slice(cursor));
  return parts;
}

