import { requireAdminPage } from '@/lib/auth/admin';
/**
 * Review queue for external streamers (non-roster YouTube/Twitch channels
 * pulled out of stream descriptions by the classifier's URL-extraction
 * pass). Pending rows surface here; admin clicks Approve to promote them
 * onto every host stream's chip strip.
 *
 * Default tab is "pending" — the only state that actually needs human
 * intervention. Approved / rejected stay reachable via filter so labels
 * can be cleaned up after the fact.
 */
import Link from 'next/link';
import { adminExternalStreamers } from '@/lib/admin/page-queries';
import { ExternalStreamerRow } from './_row';

export const dynamic = 'force-dynamic';

type ReviewFilter = 'pending' | 'approved' | 'rejected' | 'all';

interface PageProps {
  searchParams: Promise<{ status?: string }>;
}

export default async function AdminExternalStreamersPage({ searchParams }: PageProps) {
  await requireAdminPage();
  const sp = await searchParams;
  const status = normalizeStatus(sp.status);

  // The latest 200 rows scoped to the filter (with first-seen stream context
  // and mention counts) and the per-status tab counts.
  const { rows, counts } = await adminExternalStreamers(status);

  const countOf = (s: 'pending' | 'approved' | 'rejected') =>
    counts.find((c) => c.status === s)?.count ?? 0;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold">External streamers</h1>
        <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
          Non-roster channels the classifier pulled out of stream descriptions.
          Approving a row promotes it onto every host&apos;s chip strip.
        </p>
      </div>
      <nav className="flex gap-2 text-sm">
        <FilterTab label={`Pending (${countOf('pending')})`} current={status} target="pending" />
        <FilterTab label={`Approved (${countOf('approved')})`} current={status} target="approved" />
        <FilterTab label={`Rejected (${countOf('rejected')})`} current={status} target="rejected" />
        <FilterTab label="All" current={status} target="all" />
      </nav>
      {rows.length === 0 ? (
        <div className="rounded-md border border-dashed border-[hsl(var(--border))] p-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
          {status === 'pending'
            ? 'No external streamers awaiting review.'
            : `No ${status} external streamers.`}
        </div>
      ) : (
        <ul className="space-y-3">
          {rows.map((r) => (
            <ExternalStreamerRow key={r.id} row={r} />
          ))}
        </ul>
      )}
    </div>
  );
}

function normalizeStatus(value: string | undefined): ReviewFilter {
  if (value === 'approved' || value === 'rejected' || value === 'all') return value;
  return 'pending';
}

function FilterTab({
  label,
  current,
  target,
}: {
  label: string;
  current: ReviewFilter;
  target: ReviewFilter;
}) {
  const isActive = current === target;
  return (
    <Link
      href={`/admin/external-streamers?status=${target}`}
      className={
        isActive
          ? 'rounded-md bg-[var(--ts-accent)] px-3 py-1.5 font-medium text-[var(--ts-accent-on)]'
          : 'rounded-md border border-[hsl(var(--border))] px-3 py-1.5 hover:bg-[hsl(var(--muted))]'
      }
    >
      {label}
    </Link>
  );
}
