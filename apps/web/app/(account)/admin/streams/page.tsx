import { requireAdminPage } from '@/lib/auth/admin';
import Link from 'next/link';
import { adminStreamRows } from '@/lib/admin/page-queries';
import { StreamHideToggle } from './_toggle';

export const dynamic = 'force-dynamic';

export default async function AdminStreamsPage() {
  await requireAdminPage();
  const rows = await adminStreamRows();

  return (
    <div className="space-y-4">
      <h1 className="font-display text-2xl font-semibold">Streams ({rows.length})</h1>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-[hsl(var(--border))] text-left text-xs uppercase text-[hsl(var(--muted-foreground))]">
            <th className="py-2 pr-2">Title</th>
            <th className="py-2 px-2">Channel</th>
            <th className="py-2 px-2">Status</th>
            <th className="py-2 px-2">Visibility</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-[hsl(var(--border))]">
              <td className="py-2 pr-2">
                <Link href={`/watch/${r.platform}/${r.platformVideoId}`} className="hover:text-[var(--ts-accent-text)]">
                  <span className="line-clamp-1">{r.title}</span>
                </Link>
                <p className="text-xs text-[hsl(var(--muted-foreground))]">{r.platform} · {r.platformVideoId}</p>
              </td>
              <td className="py-2 px-2">
                <Link href={`/channel/${r.channelSlug}`} className="hover:text-[var(--ts-accent-text)]">
                  {r.channelDisplayName}
                </Link>
              </td>
              <td className="py-2 px-2 capitalize">{r.status}</td>
              <td className="py-2 px-2">
                <StreamHideToggle streamId={r.id} initialHidden={r.isHidden} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
