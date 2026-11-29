'use client';

import { useRouter } from 'next/navigation';
import { useActionState, useEffect } from 'react';
import { mergeSongsAction, type MergeSongsResult } from '@/lib/actions/songs';

interface Props {
  fromSongId: string;
  toSongId: string;
}

export function MergeSongsForm({ fromSongId, toSongId }: Props) {
  const router = useRouter();
  const [state, formAction, pending] = useActionState<MergeSongsResult | null, FormData>(
    async (prev, formData) => mergeSongsAction(fromSongId, toSongId, prev, formData),
    null,
  );

  useEffect(() => {
    if (state?.ok) router.push(`/admin/songs/${state.toSongId}`);
  }, [state, router]);

  return (
    <form action={formAction} className="space-y-3">
      <button
        type="submit"
        disabled={pending}
        className="rounded-md bg-rose-600 px-4 py-2 text-sm font-medium text-white hover:bg-rose-700 disabled:opacity-60"
      >
        {pending ? 'Merging...' : 'Merge source into target'}
      </button>
      {state && !state.ok && <p className="text-sm text-rose-500">{state.error}</p>}
    </form>
  );
}
