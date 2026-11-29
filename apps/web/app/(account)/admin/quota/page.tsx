import { requireAdminPage } from '@/lib/auth/admin';
import { adminQuotaReport } from '@/lib/admin/page-queries';
import { resolveYouTubeDailyQuotaLimit, youtubeQuotaDay } from '@tsukimi/platform';

export const dynamic = 'force-dynamic';

// Shared with the worker's throttle so this readout can't disagree with the
// ceiling the poll loop is actually enforcing — see
// packages/platform/src/youtube/quota-limit.ts. This page previously defaulted
// to 10000 while the project's approved ceiling is 60000, so on Vercel (where
// YOUTUBE_DAILY_QUOTA_LIMIT is not set) every bar read ~6x too full.
const DAILY_QUOTA_LIMIT = resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT);

export default async function QuotaPage() {
  await requireAdminPage();
  // Google's billing day is Pacific, not UTC — reading `current_date` off a
  // UTC Postgres made this page disagree with both the Cloud console and the
  // worker's own throttle for the first 7-8 hours of every UTC day.
  const today = youtubeQuotaDay();

  // Today's per-key breakdown and the last 7 days aggregated across keys.
  const { todayRows, trend } = await adminQuotaReport(today);

  const todayTotalUnits = todayRows.reduce((acc, r) => acc + r.unitsUsed, 0);
  const todayTotalCalls = todayRows.reduce((acc, r) => acc + r.callsCount, 0);
  const pct = (todayTotalUnits / DAILY_QUOTA_LIMIT) * 100;
  const pctClamped = Math.min(100, Math.round(pct * 10) / 10);
  const tier =
    pct >= 90 ? 'critical' : pct >= 70 ? 'warn' : pct >= 30 ? 'normal' : 'low';

  return (
    <div className="space-y-8">
      <div>
        <h1 className="font-display text-2xl font-semibold">YouTube quota</h1>
        <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
          Estimated unit consumption — recorded by the worker on every successful YouTube API call. Resets at midnight Pacific, matching Google&rsquo;s own billing day.
        </p>
      </div>

      <section className="rounded-lg border border-[hsl(var(--border))] p-5">
        <div className="flex items-baseline justify-between">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
            Today
          </h2>
          <span className="text-xs text-[hsl(var(--muted-foreground))]">
            limit {DAILY_QUOTA_LIMIT.toLocaleString()} units
          </span>
        </div>
        <div className="mt-2 flex items-baseline gap-3">
          <p className={`font-display text-4xl font-semibold ${tierColor(tier)}`}>
            {todayTotalUnits.toLocaleString()}
          </p>
          <p className="text-sm text-[hsl(var(--muted-foreground))]">
            units &middot; {todayTotalCalls.toLocaleString()} calls &middot; {pctClamped.toFixed(1)}% of limit
          </p>
        </div>
        <div className="mt-3 h-2 w-full overflow-hidden rounded bg-[hsl(var(--muted))]">
          <div
            className={`h-full transition-all ${tierBar(tier)}`}
            style={{ width: `${pctClamped}%` }}
          />
        </div>
        {tier === 'critical' && (
          <p className="mt-3 rounded-md border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
            Within 10% of the daily ceiling. Consider adding a second API key (comma-separated in YOUTUBE_API_KEYS).
          </p>
        )}
      </section>

      <section>
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
          Today by API key ({todayRows.length})
        </h2>
        {todayRows.length === 0 ? (
          <p className="text-sm text-[hsl(var(--muted-foreground))]">
            No calls recorded yet today. Run the worker to populate this view.
          </p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-[hsl(var(--border))] text-left text-xs uppercase text-[hsl(var(--muted-foreground))]">
                <th className="py-2 pr-2">Key suffix</th>
                <th className="py-2 px-2 text-right">Calls</th>
                <th className="py-2 px-2 text-right">Units</th>
              </tr>
            </thead>
            <tbody>
              {todayRows.map((r) => (
                <tr key={r.apiKeySuffix} className="border-b border-[hsl(var(--border))]">
                  <td className="py-2 pr-2 font-mono text-xs">…{r.apiKeySuffix}</td>
                  <td className="py-2 px-2 text-right font-mono">{r.callsCount.toLocaleString()}</td>
                  <td className="py-2 px-2 text-right font-mono">{r.unitsUsed.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section>
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
          Last 7 days
        </h2>
        {trend.length === 0 ? (
          <p className="text-sm text-[hsl(var(--muted-foreground))]">No history yet.</p>
        ) : (
          <ul className="space-y-2">
            {trend.map((row) => {
              const dayPct = Math.min(100, (row.total_units / DAILY_QUOTA_LIMIT) * 100);
              return (
                <li key={row.date} className="flex items-center gap-3 text-sm">
                  <span className="w-24 font-mono text-xs text-[hsl(var(--muted-foreground))]">{row.date}</span>
                  <span className="flex-1">
                    <span className="block h-2 overflow-hidden rounded bg-[hsl(var(--muted))]">
                      <span className="block h-full bg-[var(--ts-accent)]" style={{ width: `${dayPct}%` }} />
                    </span>
                  </span>
                  <span className="w-32 text-right font-mono text-xs">
                    {row.total_units.toLocaleString()} u &middot; {row.total_calls.toLocaleString()} calls
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <details className="rounded-md border border-[hsl(var(--border))] p-3 text-xs text-[hsl(var(--muted-foreground))]">
        <summary className="cursor-pointer font-medium">How costs are estimated</summary>
        <ul className="mt-2 space-y-1">
          <li><code>channels.list</code> = 1 unit (channel resolution + snapshot)</li>
          <li><code>playlistItems.list</code> = 1 unit (uploads playlist enumeration)</li>
          <li><code>videos.list</code> = 1 unit (live + scheduling enrichment)</li>
          <li>Failed responses (4xx/5xx) cost 0 — only successful 200s are recorded.</li>
        </ul>
      </details>
    </div>
  );
}

function tierColor(t: 'critical' | 'warn' | 'normal' | 'low'): string {
  return (
    {
      critical: 'text-rose-600',
      warn: 'text-amber-600',
      normal: 'text-[var(--ts-accent-text)]',
      low: 'text-emerald-600',
    } as const
  )[t];
}

function tierBar(t: 'critical' | 'warn' | 'normal' | 'low'): string {
  return (
    {
      critical: 'bg-rose-500',
      warn: 'bg-amber-500',
      normal: 'bg-[var(--ts-accent)]',
      low: 'bg-emerald-500',
    } as const
  )[t];
}
