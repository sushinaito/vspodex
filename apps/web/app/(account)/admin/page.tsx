import { requireAdminPage } from '@/lib/auth/admin';
import { adminOverviewCounts } from '@/lib/admin/page-queries';
import Link from 'next/link';

// The admin layout already does an auth-gated `getSession()` (which reads
// cookies) so this page should be treated as dynamic, but Next 15's "auto"
// mode still tries to prerender it because the page itself doesn't access a
// dynamic API. Build cache previously masked this; force-dynamic makes it
// explicit and unconditional.
export const dynamic = 'force-dynamic';

export default async function AdminHomePage() {
  await requireAdminPage();
  const { channelCounts, streamCounts } = await adminOverviewCounts();

  return (
    <div className="space-y-6">
      <h1 className="font-display text-2xl font-semibold">Admin overview</h1>
      <Link href="/admin/usage" prefetch={false} className="ts-btn ts-btn--primary">View product usage and daily active users →</Link>
      <div className="grid gap-4 md:grid-cols-2">
        <Card title="Channels by review status">
          {channelCounts.length === 0 ? (
            <p className="text-sm text-[hsl(var(--muted-foreground))]">No channels yet.</p>
          ) : (
            <ul className="text-sm">
              {channelCounts.map((row) => (
                <li key={row.status} className="flex justify-between border-b border-[hsl(var(--border))] py-1.5 last:border-0">
                  <span className="capitalize">{row.status}</span>
                  <span className="font-mono">{row.count}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Streams by status">
          {streamCounts.length === 0 ? (
            <p className="text-sm text-[hsl(var(--muted-foreground))]">No streams yet — start the worker.</p>
          ) : (
            <ul className="text-sm">
              {streamCounts.map((row) => (
                <li key={row.status} className="flex justify-between border-b border-[hsl(var(--border))] py-1.5 last:border-0">
                  <span className="capitalize">{row.status}</span>
                  <span className="font-mono">{row.count}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-[hsl(var(--border))] p-4">
      <h2 className="mb-3 text-sm font-semibold">{title}</h2>
      {children}
    </div>
  );
}
