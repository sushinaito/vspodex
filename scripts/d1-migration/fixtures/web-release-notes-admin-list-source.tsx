import Link from 'next/link';
import { desc, getDb, releaseNote } from '@tsukimi/db';
import { requireAdminPage } from '@/lib/auth/admin';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { LOCALES } from '@/lib/i18n';
import { EDITING_DISABLED, mediaBaseUrl, parseStoredItems, releaseNotesEditable } from '@/lib/release-notes/model';

export const dynamic = 'force-dynamic';

export default async function AdminUpdatesPage() {
  await requireAdminPage();
  const rows = skipBuildTimeQuery() ? [] : await loadReleases();

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold">Updates</h1>
          <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
            Release notes on <Link href="/updates" className="ts-link">/updates</Link>. Publishing takes effect
            without a deploy; visitors may see the previous version for a few minutes while caches refresh.
          </p>
        </div>
        {releaseNotesEditable() ? (
        <Link
          href="/admin/updates/new"
          className="rounded-md bg-[var(--ts-accent)] px-4 py-2 text-sm font-medium text-[var(--ts-accent-on)] hover:underline underline-offset-4"
        >
          + New release
        </Link>
        ) : (
          <p className="max-w-sm text-sm text-amber-600 dark:text-amber-400">{EDITING_DISABLED}</p>
        )}
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-[hsl(var(--muted-foreground))]">No releases yet.</p>
      ) : (
        <ul className="divide-y divide-[hsl(var(--border))] rounded-lg border border-[hsl(var(--border))]">
          {rows.map((row) => (
            <li key={row.id}>
              <Link
                href={`/admin/updates/${row.id}`}
                className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-sm hover:bg-[hsl(var(--muted))]"
              >
                <span className="font-mono">{row.releaseDate}</span>
                <span
                  className={`rounded px-1.5 py-0.5 text-xs font-semibold ${
                    row.status === 'published'
                      ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                      : 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
                  }`}
                >
                  {row.status === 'published' ? 'Published' : 'Draft'}
                </span>
                <span className="text-[hsl(var(--muted-foreground))]">
                  {row.itemCount} item{row.itemCount === 1 ? '' : 's'}
                  {row.untranslated > 0 ? ` · ${row.untranslated} missing a translation` : ''}
                </span>
                <span className="ml-auto text-xs text-[hsl(var(--muted-foreground))]">
                  edited {row.updatedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

async function loadReleases() {
  const rows = await getDb()
    .select({
      id: releaseNote.id,
      releaseDate: releaseNote.releaseDate,
      status: releaseNote.status,
      items: releaseNote.items,
      updatedAt: releaseNote.updatedAt,
    })
    .from(releaseNote)
    .orderBy(desc(releaseNote.releaseDate))
    .limit(200);
  const base = mediaBaseUrl();
  return rows.map(({ items, ...row }) => {
    const parsed = parseStoredItems(items, base);
    return {
      ...row,
      itemCount: parsed.length,
      untranslated: parsed.filter((item) => LOCALES.some((l) => !item.text[l])).length,
    };
  });
}
