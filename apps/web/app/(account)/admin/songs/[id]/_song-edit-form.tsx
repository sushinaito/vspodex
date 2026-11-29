'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useActionState, useEffect } from 'react';
import { updateSongAction, type UpdateSongResult } from '@/lib/actions/songs';
import type { AdminSongDetail } from '@/lib/music/admin-song-queries';

interface Props {
  song: AdminSongDetail;
}

export function SongEditForm({ song }: Props) {
  const router = useRouter();
  const [state, formAction, pending] = useActionState<UpdateSongResult | null, FormData>(
    async (prev, formData) => updateSongAction(song.id, prev, formData),
    null,
  );

  useEffect(() => {
    if (state?.ok) router.refresh();
  }, [state, router]);

  return (
    <form action={formAction} className="grid gap-4">
      <div className="grid gap-4 md:grid-cols-2">
        <Field
          label="Canonical title"
          name="canonicalTitle"
          defaultValue={song.canonicalTitle}
          maxLength={200}
          required
        />
        <Field
          label="Romanized title"
          name="romanizedTitle"
          defaultValue={song.romanizedTitle ?? ''}
          maxLength={200}
        />
        <Field
          label="Original artist"
          name="originalArtist"
          defaultValue={song.originalArtist ?? ''}
          maxLength={200}
        />
        <label className="text-sm">
          <span className="mb-1 block font-medium">Song type</span>
          <select
            name="songType"
            defaultValue={song.songType}
            className="w-full rounded-md border border-[hsl(var(--border))] bg-transparent px-3 py-2 text-sm focus:border-[var(--ts-ink)] focus:outline-[var(--ts-ink)]"
          >
            <option value="cover">cover</option>
            <option value="original">original</option>
            <option value="group_release">group_release</option>
          </select>
        </label>
        <Field
          label="Release year"
          name="releaseYear"
          type="number"
          defaultValue={song.releaseYear?.toString() ?? ''}
          min={1900}
          max={2100}
        />
        <Field
          label="Language"
          name="language"
          defaultValue={song.language ?? ''}
          maxLength={32}
          placeholder="ja, en, zh..."
        />
      </div>

      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          name="isVspoOriginal"
          defaultChecked={song.isVspoOriginal}
        />
        <span>VSpo original</span>
      </label>

      <label className="text-sm">
        <span className="mb-1 block font-medium">Notes</span>
        <textarea
          name="notes"
          defaultValue={song.notes ?? ''}
          rows={4}
          maxLength={2000}
          className="w-full rounded-md border border-[hsl(var(--border))] bg-transparent px-3 py-2 text-sm focus:border-[var(--ts-ink)] focus:outline-[var(--ts-ink)]"
        />
      </label>

      <label className="text-sm">
        <span className="mb-1 block font-medium">Tags</span>
        <textarea
          name="tags"
          defaultValue={song.tags.join('\n')}
          rows={4}
          placeholder="One tag per line or comma separated"
          className="w-full rounded-md border border-[hsl(var(--border))] bg-transparent px-3 py-2 text-sm focus:border-[var(--ts-ink)] focus:outline-[var(--ts-ink)]"
        />
      </label>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="rounded-md bg-[var(--ts-accent)] px-4 py-2 text-sm font-medium text-[var(--ts-accent-on)] hover:underline underline-offset-4 disabled:opacity-60"
        >
          {pending ? 'Saving...' : 'Save song'}
        </button>
        <Link
          href={`/admin/songs/merge?from=${encodeURIComponent(song.id)}`}
          className="rounded-md border border-[hsl(var(--border))] px-4 py-2 text-sm hover:bg-[hsl(var(--muted))]"
        >
          Merge into another song
        </Link>
        <Link
          href={`/songs/${song.id}`}
          className="rounded-md border border-[hsl(var(--border))] px-4 py-2 text-sm hover:bg-[hsl(var(--muted))]"
        >
          Public page
        </Link>
        {state && (
          <span className={`text-sm ${state.ok ? 'text-emerald-500' : 'text-rose-500'}`}>
            {state.ok ? 'Saved.' : state.error}
          </span>
        )}
      </div>
    </form>
  );
}

function Field({
  label,
  name,
  defaultValue,
  type = 'text',
  maxLength,
  min,
  max,
  placeholder,
  required,
}: {
  label: string;
  name: string;
  defaultValue: string;
  type?: string;
  maxLength?: number;
  min?: number;
  max?: number;
  placeholder?: string;
  required?: boolean;
}) {
  return (
    <label className="text-sm">
      <span className="mb-1 block font-medium">{label}</span>
      <input
        type={type}
        name={name}
        defaultValue={defaultValue}
        maxLength={maxLength}
        min={min}
        max={max}
        placeholder={placeholder}
        required={required}
        className="w-full rounded-md border border-[hsl(var(--border))] bg-transparent px-3 py-2 text-sm focus:border-[var(--ts-ink)] focus:outline-[var(--ts-ink)]"
      />
    </label>
  );
}
