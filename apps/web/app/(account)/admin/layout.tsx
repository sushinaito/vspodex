import type { Metadata } from 'next';
import Link from 'next/link';
import { requireAdminPage } from '@/lib/auth/admin';

// Admin UI is English-only (see the nav below), so is its title. Pages
// beneath inherit it through the account layout's template.
export const metadata: Metadata = {
  title: 'Admin',
};

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  await requireAdminPage();

  return (
    <div className="mx-auto grid max-w-6xl gap-6 px-4 py-8 md:grid-cols-[200px_1fr]">
      <aside className="space-y-1 text-sm">
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
          Admin
        </h2>
        <Link href="/admin" className="block rounded px-3 py-1.5 hover:bg-[hsl(var(--muted))]">
          Overview
        </Link>
        <Link href="/admin/usage" prefetch={false} className="block rounded px-3 py-1.5 hover:bg-[hsl(var(--muted))]">
          Product usage
        </Link>
        <Link href="/admin/channels" className="block rounded px-3 py-1.5 hover:bg-[hsl(var(--muted))]">
          Channels
        </Link>
        <Link href="/admin/channels/new" className="block rounded px-3 py-1.5 hover:bg-[hsl(var(--muted))]">
          + Add channel
        </Link>
        <Link href="/admin/streams" className="block rounded px-3 py-1.5 hover:bg-[hsl(var(--muted))]">
          Streams
        </Link>
        <Link href="/admin/music/review" className="block rounded px-3 py-1.5 hover:bg-[hsl(var(--muted))]">
          Music review
        </Link>
        <Link href="/admin/collaborators" className="block rounded px-3 py-1.5 hover:bg-[hsl(var(--muted))]">
          Collaborator review
        </Link>
        <Link href="/admin/external-streamers" className="block rounded px-3 py-1.5 hover:bg-[hsl(var(--muted))]">
          External streamers
        </Link>
        <Link href="/admin/quota" className="block rounded px-3 py-1.5 hover:bg-[hsl(var(--muted))]">
          YouTube quota
        </Link>
        <Link href="/admin/feedback" className="block rounded px-3 py-1.5 hover:bg-[hsl(var(--muted))]">
          Feedback
        </Link>
        <Link href="/admin/updates" className="block rounded px-3 py-1.5 hover:bg-[hsl(var(--muted))]">
          Updates
        </Link>
      </aside>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
