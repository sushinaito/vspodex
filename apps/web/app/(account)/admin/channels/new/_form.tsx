'use client';

import { useActionState } from 'react';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { addChannelAction, type AddChannelResult } from '@/lib/actions/channels';

const initial: AddChannelResult | null = null;

export function AddChannelForm() {
  const router = useRouter();
  const [state, formAction, pending] = useActionState<AddChannelResult | null, FormData>(
    async (prev, formData) => addChannelAction(prev, formData),
    initial,
  );

  useEffect(() => {
    if (state?.ok) {
      const t = setTimeout(() => router.push('/admin/channels'), 800);
      return () => clearTimeout(t);
    }
  }, [state, router]);

  return (
    <form action={formAction} className="space-y-4">
      <div>
        <label htmlFor="url" className="mb-1 block text-sm font-medium">
          Channel URL or @handle
        </label>
        <input
          id="url"
          name="url"
          required
          placeholder="https://www.youtube.com/@AZKi_VSpo"
          className="w-full rounded-md border border-[hsl(var(--border))] bg-transparent px-3 py-2 text-sm focus:border-[var(--ts-ink)] focus:outline-[var(--ts-ink)]"
        />
      </div>
      <div>
        <label htmlFor="platform" className="mb-1 block text-sm font-medium">
          Platform
        </label>
        <select
          id="platform"
          name="platform"
          className="rounded-md border border-[hsl(var(--border))] bg-transparent px-3 py-2 text-sm focus:border-[var(--ts-ink)] focus:outline-[var(--ts-ink)]"
          defaultValue="youtube"
        >
          <option value="youtube">YouTube</option>
          <option value="twitch">Twitch</option>
        </select>
      </div>
      <button
        type="submit"
        disabled={pending}
        className="rounded-md bg-[var(--ts-accent)] px-4 py-2 text-sm font-medium text-[var(--ts-accent-on)] hover:underline underline-offset-4 disabled:opacity-60"
      >
        {pending ? 'Resolving…' : 'Add channel'}
      </button>
      {state && (
        <div
          className={`rounded-md border p-3 text-sm ${
            state.ok
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {state.ok
            ? `Added! Redirecting to channel list… (slug: ${state.slug})`
            : state.error}
        </div>
      )}
    </form>
  );
}
