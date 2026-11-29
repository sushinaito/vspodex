import { requireAdminPage } from '@/lib/auth/admin';
import Link from 'next/link';
import { adminChannelRows } from '@/lib/admin/page-queries';
import { ChannelRow } from './_row';

export const dynamic = 'force-dynamic';

export default async function AdminChannelsPage() {
  await requireAdminPage();
  const rows = await adminChannelRows();

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="font-display text-2xl font-semibold">Channels ({rows.length})</h1>
        <Link
          href="/admin/channels/new"
          className="rounded-md bg-[var(--ts-accent)] px-3 py-1.5 text-sm font-medium text-[var(--ts-accent-on)] hover:underline underline-offset-4"
        >
          + Add channel
        </Link>
      </div>
      {rows.length === 0 ? (
        <div className="rounded-md border border-dashed border-[hsl(var(--border))] p-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
          No channels yet. Add one to get started.
        </div>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-[hsl(var(--border))] text-left text-xs uppercase text-[hsl(var(--muted-foreground))]">
              <th className="py-2 pr-2">Channel</th>
              <th className="py-2 px-2">Platform</th>
              <th className="py-2 px-2">Review</th>
              <th className="py-2 px-2">Active</th>
              <th className="py-2 px-2">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <ChannelRow key={r.id} row={r} />
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
