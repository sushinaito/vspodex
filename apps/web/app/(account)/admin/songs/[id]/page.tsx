import { requireAdminPage } from '@/lib/auth/admin';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getAdminSongDetail } from '@/lib/music/admin-song-queries';
import { SongEditForm } from './_song-edit-form';
import { isUuid } from '@/lib/utils';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function AdminSongEditPage({ params }: PageProps) {
  await requireAdminPage();
  const { id } = await params;
  if (!isUuid(id)) notFound();

  const song = await getAdminSongDetail(id);
  if (!song) notFound();

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Link
          href="/songs"
          className="inline-block text-sm text-[hsl(var(--muted-foreground))] hover:text-[var(--ts-accent-text)]"
        >
          ← Songs
        </Link>
        <div>
          <h1 className="font-display text-2xl font-semibold">Edit song</h1>
          <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
            {song.performanceCount} linked performance(s). Last updated{' '}
            {song.updatedAt.toISOString().slice(0, 10)}.
          </p>
        </div>
      </div>

      <SongEditForm song={song} />
    </div>
  );
}
