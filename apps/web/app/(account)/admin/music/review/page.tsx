import { requireAdminPage } from '@/lib/auth/admin';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { CollectionPager } from '@/components/collection';
import { getRequestLocale, tFor } from '@/lib/i18n-server';
import { readPage } from '@/lib/pagination';
import {
  countPendingPerformances,
  reasonBreakdown,
  listPendingPerformances,
} from '@/lib/music/review-queries';
import { ReviewList } from './_review-list';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<{ p?: string; reason?: string }>;
}

export default async function MusicReviewPage({ searchParams }: PageProps) {
  await requireAdminPage();
  const locale = await getRequestLocale();
  const t = tFor(locale);
  const params = await searchParams;
  const page = readPage(params.p);
  const reasonFilter = params.reason && params.reason !== 'all' ? params.reason : null;

  const [total, breakdown, listing] = await Promise.all([
    countPendingPerformances(),
    reasonBreakdown(),
    listPendingPerformances({ page, reasonFilter }),
  ]);

  const filteredTotal = reasonFilter
    ? breakdown.find((b) => b.classifierReason === reasonFilter)?.total ?? 0
    : total;
  const totalPages = Math.max(1, Math.ceil(filteredTotal / listing.pageSize));

  const pageHref = (n: number) => {
    const sp = new URLSearchParams();
    if (reasonFilter) sp.set('reason', reasonFilter);
    if (n > 1) sp.set('p', String(n));
    return `/admin/music/review?${sp}`;
  };
  if (page > totalPages) redirect(pageHref(totalPages));
  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold">
          Music review queue ({total} pending)
        </h1>
        <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
          Approve to assign a song; reject to mark as not music. Higher classifier scores
          first — bracketed JP forms (歌ってみた / 【MV】 / 【Original】) are 1.0.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <FilterChip
          label={`All (${total})`}
          href="/admin/music/review"
          active={!reasonFilter}
        />
        {breakdown.map((b) => (
          <FilterChip
            key={b.classifierReason}
            label={`${b.classifierReason} (${b.total})`}
            href={`/admin/music/review?reason=${encodeURIComponent(b.classifierReason)}`}
            active={reasonFilter === b.classifierReason}
          />
        ))}
      </div>

      {listing.rows.length === 0 ? (
        <div className="rounded-md border border-dashed border-[hsl(var(--border))] p-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
          {total === 0 ? 'Nothing pending. Run the seed-music worker to populate.' : 'No rows match this filter.'}
        </div>
      ) : (
        <ReviewList rows={listing.rows} />
      )}

      <CollectionPager
        mode="pages"
        ariaLabel={t('search.paginationAria')}
        page={page}
        lastPage={totalPages}
        pageHref={pageHref}
        pageParam="p"
        total={filteredTotal}
        pageSize={listing.pageSize}
        locale={locale}
        prevLabel={t('pager.prev')}
        nextLabel={t('pager.next')}
        jumpLabel={t('pager.jump')}
        jumpAria={t('pager.jumpAria')}
        jumpGo={t('pager.jumpGo')}
        gapLabel={t('pager.gap')}
        pageAria={(n) => t('pager.pageAria', { page: n })}
        rangeLabel={(from, to, total) => t('pager.range', { from, to, total })}
      />
    </div>
  );
}

function FilterChip({ label, href, active }: { label: string; href: string; active: boolean }) {
  return (
    <Link
      href={href}
      className={`rounded-full border px-3 py-1 transition-colors ${
        active
          ? 'border-[var(--ts-accent)] bg-[var(--ts-accent)] text-[var(--ts-accent-on)]'
          : 'border-[hsl(var(--border))] hover:bg-[hsl(var(--muted))]'
      }`}
    >
      {label}
    </Link>
  );
}
