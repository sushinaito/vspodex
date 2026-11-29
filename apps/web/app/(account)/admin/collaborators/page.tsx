import { requireAdminPage } from '@/lib/auth/admin';
/**
 * Review queue for pending stream_collaborator rows — names the LLM
 * extracted but the auto-approve gate didn't clear. Typically:
 *
 *   - roster member the trigram missed (kana/romaji edge case, or the
 *     name was wrapped in honorifics the normalizer didn't strip)
 *   - non-roster person who the URL extractor caught separately as an
 *     external_streamer (we surface those as a quick "link to existing
 *     external" affordance so the duplicate "?" chip disappears)
 *   - model false-positive (org name spillover, host's own name, etc.)
 *
 * For each row we precompute the top-3 roster candidates by pg_trgm
 * similarity (mirrors verifyCollaboratorMatch's scoring) AND top-3
 * existing external_streamer candidates. Admin picks one with a single
 * click — or rejects.
 */
import Link from 'next/link';
import { adminCollaboratorQueue } from '@/lib/admin/page-queries';
import { CollaboratorRow } from './_row';

export const dynamic = 'force-dynamic';

type ReviewFilter = 'pending' | 'approved' | 'rejected';

interface PageProps {
  searchParams: Promise<{ status?: string }>;
}

export type { CollabQueueRow } from '@/lib/admin/page-queries';

export default async function AdminCollaboratorsPage({ searchParams }: PageProps) {
  await requireAdminPage();
  const sp = await searchParams;
  const status = normalizeStatus(sp.status);
  // Queue rows with their precomputed top-3 roster and external candidates,
  // and per-status counts. Counts must match each tab's displayed scope:
  // Pending is filtered to ROSTER-side review work (unmatched + no
  // external_streamer link) so the tab badge reflects "what's left to do".
  // Approved/Rejected count all rows in that state — including auto-approved
  // rows and rows approved via this queue — so the badges work as a
  // recent-history readout.
  const { rows, countsRows } = await adminCollaboratorQueue(status);
  const countOf = (s: ReviewFilter) => {
    const row = countsRows.find((c) => c.status === s);
    if (!row) return 0;
    return s === 'pending' ? row.pending_unmatched : row.total;
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold">Collaborator review</h1>
        <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
          LLM-extracted names that the trigram verifier couldn&apos;t auto-link to a roster
          channel. Pick a match or reject.
        </p>
      </div>
      <nav className="flex gap-2 text-sm">
        <FilterTab label={`Pending (${countOf('pending')})`} current={status} target="pending" />
        <FilterTab label={`Approved (${countOf('approved')})`} current={status} target="approved" />
        <FilterTab label={`Rejected (${countOf('rejected')})`} current={status} target="rejected" />
      </nav>
      {rows.length === 0 ? (
        <div className="rounded-md border border-dashed border-[hsl(var(--border))] p-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
          {status === 'pending'
            ? 'Nothing left to review — the auto-approve gate cleared all recent rows.'
            : `No ${status} collaborator rows.`}
        </div>
      ) : (
        <ul className="space-y-3">
          {rows.map((row) => (
            <CollaboratorRow key={row.id} row={row} />
          ))}
        </ul>
      )}
    </div>
  );
}

function normalizeStatus(value: string | undefined): ReviewFilter {
  if (value === 'approved' || value === 'rejected') return value;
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
      href={`/admin/collaborators?status=${target}`}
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
