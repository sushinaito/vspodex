import { requireAdminPage } from '@/lib/auth/admin';
import Link from 'next/link';
import { getSongMergePreview, type AdminSongDetail } from '@/lib/music/admin-song-queries';
import { MergeSongsForm } from './_merge-form';
import { isUuid } from '@/lib/utils';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<{ from?: string; to?: string }>;
}

export default async function SongMergePage({ searchParams }: PageProps) {
  await requireAdminPage();
  const params = await searchParams;
  const from = params.from?.trim() ?? '';
  const to = params.to?.trim() ?? '';
  const canPreview = isUuid(from) && isUuid(to) && from !== to;
  const preview = canPreview ? await getSongMergePreview(from, to) : null;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold">Merge songs</h1>
        <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
          Move every performance from the source song to the target song, then delete the source.
        </p>
      </div>

      <form action="/admin/songs/merge" className="grid gap-3 md:grid-cols-[1fr_1fr_auto]">
        <Field label="Source song ID" name="from" defaultValue={from} />
        <Field label="Target song ID" name="to" defaultValue={to} />
        <div className="flex items-end">
          <button
            type="submit"
            className="w-full rounded-md border border-[hsl(var(--border))] px-4 py-2 text-sm hover:bg-[hsl(var(--muted))]"
          >
            Preview
          </button>
        </div>
      </form>

      {from && to && from === to && (
        <p className="rounded-md border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
          Choose two different songs.
        </p>
      )}

      {canPreview && !preview && (
        <p className="rounded-md border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
          Could not load both songs.
        </p>
      )}

      {preview && (
        <section className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <SongCard title="Source: will be deleted" song={preview.from} tone="source" />
            <SongCard title="Target: will remain" song={preview.to} tone="target" />
          </div>
          <MergeSongsForm fromSongId={preview.from.id} toSongId={preview.to.id} />
        </section>
      )}
    </div>
  );
}

function Field({
  label,
  name,
  defaultValue,
}: {
  label: string;
  name: string;
  defaultValue: string;
}) {
  return (
    <label className="text-sm">
      <span className="mb-1 block font-medium">{label}</span>
      <input
        name={name}
        defaultValue={defaultValue}
        className="w-full rounded-md border border-[hsl(var(--border))] bg-transparent px-3 py-2 font-mono text-xs focus:border-[var(--ts-ink)] focus:outline-[var(--ts-ink)]"
      />
    </label>
  );
}

function SongCard({
  title,
  song,
  tone,
}: {
  title: string;
  song: AdminSongDetail;
  tone: 'source' | 'target';
}) {
  return (
    <article
      className={`rounded-md border p-4 ${
        tone === 'source'
          ? 'border-rose-300 bg-rose-50 text-zinc-800'
          : 'border-emerald-300 bg-emerald-50 text-zinc-800'
      }`}
    >
      <h2 className="text-xs font-semibold uppercase tracking-wide text-zinc-600">
        {title}
      </h2>
      <div className="mt-2 space-y-1 text-sm">
        <p className="font-medium text-zinc-950">{song.canonicalTitle}</p>
        {song.romanizedTitle && <p>{song.romanizedTitle}</p>}
        {song.originalArtist && <p>Original: {song.originalArtist}</p>}
        <p>
          {song.songType} · {song.performanceCount} performance(s)
        </p>
        {song.tags.length > 0 && <p>Tags: {song.tags.join(', ')}</p>}
      </div>
      <Link
        href={`/admin/songs/${song.id}`}
        className="mt-3 inline-block text-xs font-medium text-[var(--ts-accent-text)] hover:underline"
      >
        Edit this song
      </Link>
    </article>
  );
}
