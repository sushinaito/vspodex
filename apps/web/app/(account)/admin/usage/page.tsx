import { requireAdminPage } from '@/lib/auth/admin';
import { getUsageSnapshot } from '@/lib/usage/server';
import { UsageDashboard } from '../_usage-dashboard';
export const dynamic = 'force-dynamic';
export default async function UsagePage() {
  await requireAdminPage();
  return <UsageDashboard snapshot={await getUsageSnapshot()} />;
}
