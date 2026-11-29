import 'server-only';
import { getDb, usageQuery } from '@tsukimi/db';
import { withActionDeadline } from '@/lib/actions/action-deadline';
import { emptySnapshot, type UsageSnapshot } from './model';
import { usageDay } from './events';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { readBrowserUsage } from '../../cloudflare/product-usage';
let cached: { key: string; expires: number; value: Promise<UsageSnapshot> } | undefined;
let browserCached: { key: string; expires: number; snapshot: UsageSnapshot } | undefined;
/** Admin-only callers. Process cache avoids adding ISR writes for analytics. */
export function getUsageSnapshot(): Promise<UsageSnapshot> {
  let bindings: CloudflareEnv | undefined;
  try { bindings = getCloudflareContext().env; } catch { /* Vercel/local path below. */ }
  if (bindings) {
    const scope = bindings.PRODUCT_USAGE_SCOPE === 'production' ? 'production' : 'preview';
    const unavailable = (status: UsageSnapshot['status']) => ({ ...emptySnapshot(status, scope), identityMode: 'browser' as const });
    if (bindings.PRODUCT_USAGE_ENABLED !== '1' || !bindings.PRODUCT_USAGE_DB ||
        !['production', 'preview'].includes(bindings.PRODUCT_USAGE_SCOPE))
      return Promise.resolve(unavailable('not_configured'));
    const today = usageDay();
    const key = `${scope}:${today}`;
    if (browserCached?.key === key && browserCached.expires > Date.now())
      return Promise.resolve(browserCached.snapshot);
    return readBrowserUsage(bindings.PRODUCT_USAGE_DB, scope, today).then((snapshot) => {
      browserCached = { key, expires: Date.now() + 300_000, snapshot };
      return snapshot;
    }).catch(() => unavailable('unavailable'));
  }
  const scope = process.env.VERCEL_ENV === 'production' ? 'production' : 'preview';
  if (!['preview', 'production'].includes(process.env.VERCEL_ENV ?? ''))
    return Promise.resolve(emptySnapshot('not_configured', scope));
  const today = usageDay();
  const key = `${scope}:${today}`;
  if (cached?.key === key && cached.expires > Date.now()) return cached.value;
  const value = withActionDeadline(
    'product-usage-read',
    async (deadline) => {
      const rows = await deadline.phase('db:usage-summary', () =>
        getDb().execute<{ snapshot: Pick<UsageSnapshot, 'days' | 'periods' | 'trackingSince'> }>(
          usageQuery(scope, today),
        ),
      );
      if (!rows[0]?.snapshot) throw new Error('Missing usage aggregate');
      return { ...emptySnapshot('ready', scope), today, ...rows[0].snapshot };
    },
    { deadlineMs: 5000 },
  ).catch(() => emptySnapshot('unavailable', scope));
  cached = { key, expires: Date.now() + 300_000, value };
  return value;
}
