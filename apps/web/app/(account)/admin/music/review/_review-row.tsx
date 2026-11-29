'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import {
  approvePerformanceAction,
  rejectPerformanceAction,
  searchSongsAction,
} from '@/lib/actions/performance';
import type { PendingPerformanceRow, SongSuggestion } from '@/lib/music/review-queries';
import { titleHint, artistHint } from '@/lib/music/title-hints';
import { externalWatchUrl } from '@/lib/platform-links';

type SongType = 'cover' | 'original' | 'group_release';

interface RowProps {
  row: PendingPerformanceRow;
  selected: boolean;
  onToggleSelected: (id: string, next: boolean) => void;
  disableSelection?: boolean;
}

const performanceTypeLabel: Record<string, string> = {
  cover_video: 'Cover',
  mv: 'MV',
  original: 'Original',
  studio_release: 'Studio',
};

export function ReviewRow({ row, selected, onToggleSelected, disableSelection }: RowProps) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function reject() {
    if (!confirm('Mark as not-music? This sets review_status=rejected and is_active=false.')) return;
    setError(null);
    startTransition(async () => {
      const result = await rejectPerformanceAction(row.id);
      if (!result.ok) setError(result.error);
      else router.refresh();
    });
  }

  const watchUrl = externalWatchUrl(row.platform, row.platformVideoId);

  return (
    <article
      className={`rounded-md border p-3 transition-colors ${
        selected
          ? 'border-[var(--ts-accent)] bg-[var(--ts-accent-soft)]'
          : 'border-[hsl(var(--border))]'
      }`}
    >
      <div className="flex gap-3">
        <label className="flex flex-shrink-0 items-start pt-1">
          <input
            type="checkbox"
            checked={selected}
            disabled={disableSelection || pending}
            onChange={(e) => onToggleSelected(row.id, e.target.checked)}
            aria-label="Select for bulk action"
            className="h-4 w-4"
          />
        </label>
        <a
          href={watchUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="flex-shrink-0"
        >
          {row.thumbnailUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={row.thumbnailUrl}
              alt=""
              className="h-20 w-36 rounded object-cover"
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="grid h-20 w-36 place-items-center rounded bg-[hsl(var(--muted))] text-xs text-[hsl(var(--muted-foreground))]">
              no thumb
            </div>
          )}
        </a>
        <div className="min-w-0 flex-1">
          <a
            href={watchUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="block font-medium hover:text-[var(--ts-accent-text)]"
            title={row.titleRaw}
          >
            <span className="line-clamp-2">{row.titleRaw}</span>
          </a>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
            <Link href={`/channel/${row.channel.slug}`} className="hover:text-[var(--ts-accent-text)]">
              {row.channel.displayName}
            </Link>
            <span>·</span>
            <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono">
              {performanceTypeLabel[row.performanceType] ?? row.performanceType}
            </span>
            {row.classifierReason && (
              <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono">
                {row.classifierReason}
              </span>
            )}
            {row.classifierScore != null && (
              <span className={`rounded px-1.5 py-0.5 font-mono ${
                row.classifierScore >= 0.9
                  ? 'bg-emerald-100 text-emerald-800'
                  : row.classifierScore >= 0.7
                  ? 'bg-sky-100 text-sky-800'
                  : 'bg-amber-100 text-amber-800'
              }`}>
                {row.classifierScore.toFixed(2)}
              </span>
            )}
          </div>
        </div>
        <div className="flex flex-shrink-0 flex-col gap-2">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            disabled={pending}
            className="rounded border border-emerald-300 bg-emerald-50 px-3 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
          >
            {expanded ? 'Cancel' : 'Approve'}
          </button>
          <button
            type="button"
            onClick={reject}
            disabled={pending}
            className="rounded border border-rose-300 bg-rose-50 px-3 py-1 text-xs font-medium text-rose-800 hover:bg-rose-100 disabled:opacity-50"
          >
            Reject
          </button>
        </div>
      </div>

      {error && <p className="mt-2 text-xs text-rose-600">{error}</p>}

      {expanded && (
        <ApproveForm
          performanceId={row.id}
          defaultTitle={titleHint(row.titleRaw)}
          defaultArtist={artistHint(row.titleRaw)}
          defaultType={defaultSongType(row.performanceType)}
          onSuccess={() => {
            setExpanded(false);
            router.refresh();
          }}
          onError={setError}
        />
      )}
    </article>
  );
}

function ApproveForm({
  performanceId,
  defaultTitle,
  defaultArtist,
  defaultType,
  onSuccess,
  onError,
}: {
  performanceId: string;
  defaultTitle: string;
  defaultArtist: string;
  defaultType: SongType;
  onSuccess: () => void;
  onError: (msg: string) => void;
}) {
  const [mode, setMode] = useState<'create' | 'pick'>('create');
  const [title, setTitle] = useState(defaultTitle);
  const [artist, setArtist] = useState(defaultArtist);
  const [songType, setSongType] = useState<SongType>(defaultType);
  const [releaseYear, setReleaseYear] = useState('');
  const [isVspoOriginal, setIsVspoOriginal] = useState(defaultType !== 'cover');

  const [pickedSongId, setPickedSongId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [suggestions, setSuggestions] = useState<SongSuggestion[]>([]);
  const [searching, setSearching] = useState(false);

  const [submitting, startSubmit] = useTransition();

  async function handleSearch(q: string) {
    setSearchQuery(q);
    setPickedSongId(null);
    if (q.trim().length === 0) {
      setSuggestions([]);
      return;
    }
    setSearching(true);
    const res = await searchSongsAction(q);
    setSearching(false);
    setSuggestions(res);
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    startSubmit(async () => {
      const input =
        mode === 'pick' && pickedSongId
          ? { kind: 'use-song' as const, performanceId, songId: pickedSongId }
          : {
              kind: 'create-song' as const,
              performanceId,
              song: {
                canonicalTitle: title.trim(),
                originalArtist: artist.trim() ? artist.trim() : null,
                songType,
                releaseYear: releaseYear ? Number(releaseYear) : null,
                isVspoOriginal,
              },
            };
      const result = await approvePerformanceAction(input);
      if (!result.ok) onError(result.error);
      else onSuccess();
    });
  }

  return (
    <form onSubmit={submit} className="mt-3 grid gap-3 rounded-md bg-[hsl(var(--muted))] p-3">
      <div className="flex gap-2 text-xs">
        <button
          type="button"
          onClick={() => setMode('create')}
          className={`rounded px-2 py-1 ${
            mode === 'create' ? 'bg-[var(--ts-accent)] text-[var(--ts-accent-on)]' : 'bg-white'
          }`}
        >
          Create new song
        </button>
        <button
          type="button"
          onClick={() => setMode('pick')}
          className={`rounded px-2 py-1 ${
            mode === 'pick' ? 'bg-[var(--ts-accent)] text-[var(--ts-accent-on)]' : 'bg-white'
          }`}
        >
          Pick existing
        </button>
      </div>

      {mode === 'create' ? (
        <div className="grid gap-2 md:grid-cols-2">
          <label className="text-xs">
            <span className="mb-1 block font-medium">Canonical title *</span>
            <input
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={200}
              className="w-full rounded border border-[hsl(var(--border))] bg-white px-2 py-1 text-sm"
            />
          </label>
          <label className="text-xs">
            <span className="mb-1 block font-medium">Original artist (blank if VSpo original)</span>
            <input
              value={artist}
              onChange={(e) => setArtist(e.target.value)}
              maxLength={200}
              className="w-full rounded border border-[hsl(var(--border))] bg-white px-2 py-1 text-sm"
            />
          </label>
          <label className="text-xs">
            <span className="mb-1 block font-medium">Song type</span>
            <select
              value={songType}
              onChange={(e) => setSongType(e.target.value as SongType)}
              className="w-full rounded border border-[hsl(var(--border))] bg-white px-2 py-1 text-sm"
            >
              <option value="cover">cover</option>
              <option value="original">original</option>
              <option value="group_release">group_release</option>
            </select>
          </label>
          <label className="text-xs">
            <span className="mb-1 block font-medium">Release year</span>
            <input
              type="number"
              min={1900}
              max={2100}
              value={releaseYear}
              onChange={(e) => setReleaseYear(e.target.value)}
              className="w-full rounded border border-[hsl(var(--border))] bg-white px-2 py-1 text-sm"
            />
          </label>
          <label className="flex items-center gap-2 text-xs md:col-span-2">
            <input
              type="checkbox"
              checked={isVspoOriginal}
              onChange={(e) => setIsVspoOriginal(e.target.checked)}
            />
            <span>VSpo original (member is the original artist)</span>
          </label>
        </div>
      ) : (
        <div className="grid gap-2">
          <label className="text-xs">
            <span className="mb-1 block font-medium">Search by title</span>
            <input
              value={searchQuery}
              onChange={(e) => handleSearch(e.target.value)}
              placeholder="Type to search..."
              className="w-full rounded border border-[hsl(var(--border))] bg-white px-2 py-1 text-sm"
            />
          </label>
          {searching ? (
            <p className="text-xs text-[hsl(var(--muted-foreground))]">Searching...</p>
          ) : suggestions.length > 0 ? (
            <ul className="max-h-40 overflow-y-auto rounded border border-[hsl(var(--border))] bg-white text-xs">
              {suggestions.map((s) => (
                <li key={s.id}>
                  <button
                    type="button"
                    onClick={() => setPickedSongId(s.id)}
                    className={`block w-full px-3 py-2 text-left hover:bg-[hsl(var(--muted))] ${
                      pickedSongId === s.id ? 'bg-[var(--ts-accent-soft)]' : ''
                    }`}
                  >
                    <div className="font-medium">{s.canonicalTitle}</div>
                    <div className="text-[hsl(var(--muted-foreground))]">
                      {s.originalArtist ?? (s.isVspoOriginal ? 'VSpo original' : '—')} · {s.songType}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          ) : searchQuery.trim() ? (
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              No matches. Switch to &quot;Create new song&quot;.
            </p>
          ) : (
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              Type at least one character to search.
            </p>
          )}
        </div>
      )}

      <div className="flex justify-end gap-2">
        <button
          type="submit"
          disabled={
            submitting ||
            (mode === 'create' ? title.trim().length === 0 : !pickedSongId)
          }
          className="rounded bg-[var(--ts-accent)] px-3 py-1 text-xs font-medium text-[var(--ts-accent-on)] hover:underline underline-offset-4 disabled:opacity-50"
        >
          {submitting ? 'Saving...' : 'Approve & assign'}
        </button>
      </div>
    </form>
  );
}

function defaultSongType(performanceType: string): SongType {
  if (performanceType === 'original' || performanceType === 'studio_release') return 'original';
  return 'cover';
}
