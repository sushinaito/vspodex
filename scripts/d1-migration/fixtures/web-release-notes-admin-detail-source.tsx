import Link from 'next/link';
import { notFound } from 'next/navigation';
import { eq, getDb, releaseNote } from '@tsukimi/db';
import { requireAdminPage } from '@/lib/auth/admin';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { mediaBaseUrl, parseStoredItems, releaseNotesEditable } from '@/lib/release-notes/model';
import { isUuid } from '@/lib/utils';
import { ReleaseEditor } from '../_editor';

export const dynamic = 'force-dynamic';

/** Today in JST, the usual date for a note written now. */
function todayJst(): string {
  return new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
}

export default async function AdminUpdateEditPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdminPage();
  const { id } = await params;

  let initial: Parameters<typeof ReleaseEditor>[0]['initial'];
  if (id === 'new') {
    initial = { releaseDate: todayJst(), status: 'draft', items: [] };
  } else {
    if (!isUuid(id) || skipBuildTimeQuery()) notFound();
    const [row] = await getDb()
      .select({ id: releaseNote.id, releaseDate: releaseNote.releaseDate, status: releaseNote.status, items: releaseNote.items })
      .from(releaseNote)
      .where(eq(releaseNote.id, id))
      .limit(1);
    if (!row) notFound();
    initial = {
      id: row.id,
      releaseDate: row.releaseDate,
      status: row.status === 'published' ? 'published' : 'draft',
      items: parseStoredItems(row.items, mediaBaseUrl()),
    };
  }

  return (
    <div className="space-y-6">
      <div>
        <Link href="/admin/updates" className="text-sm text-[hsl(var(--muted-foreground))] hover:underline">
          ← All releases
        </Link>
        <h1 className="mt-2 font-display text-2xl font-semibold">
          {initial.id ? `Release ${initial.releaseDate}` : 'New release'}
        </h1>
      </div>
      <ReleaseEditor initial={initial} editable={releaseNotesEditable()} />
    </div>
  );
}
