import { USAGE_FEATURES, type UsageFeature, usageDay } from './events';
export { USAGE_FEATURES, type UsageFeature } from './events';
export type UsageRange = 7 | 30;
export interface FeatureDay {
  exposed: number;
  attempted: number;
  succeeded: number;
  failed: number;
}
export interface UsageDay {
  date: string;
  accounts: number | null;
  browsers: number | null;
  /** All observed daily browser IDs; absent in the legacy account collector. */
  visitors?: number | null;
  partial: boolean;
  batches: number;
  features: FeatureDay[];
}
export interface FeaturePeriod {
  users: number;
  repeat: number;
  activeDays: number;
}
export interface UsageSnapshot {
  identityMode?: 'browser' | 'account-and-browser';
  days: UsageDay[];
  periods: Record<UsageRange, FeaturePeriod[]>;
  today: string;
  trackingSince: string | null;
  fetchedAt: string;
  scope: 'production' | 'preview';
  status: 'ready' | 'unavailable' | 'not_configured';
}
export function datesEndingOn(today: string, count: number): string[] {
  const end = Date.parse(`${today}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) =>
    new Date(end - (count - i - 1) * 86400_000).toISOString().slice(0, 10),
  );
}
export function emptySnapshot(status: UsageSnapshot['status'], scope: UsageSnapshot['scope']): UsageSnapshot {
  return {
    days: [],
    periods: { 7: [], 30: [] },
    today: usageDay(),
    trackingSince: null,
    fetchedAt: new Date().toISOString(),
    scope,
    status,
  };
}
export function summarizeUsage(snapshot: UsageSnapshot, range: UsageRange) {
  const byDate = new Map(snapshot.days.map((d) => [d.date, d]));
  const days = datesEndingOn(snapshot.today, range + 1).map(
    (date) =>
      byDate.get(date) ?? {
        date,
        accounts: null,
        browsers: null,
        visitors: null,
        partial: false,
        batches: 0,
        features: [],
      },
  );
  const complete = days.filter(
    (d) => d.date !== snapshot.today && !d.partial && d.browsers !== null &&
      (snapshot.identityMode === 'browser' || d.accounts !== null),
  );
  const features = USAGE_FEATURES.map((feature, index) => {
    const totals = complete.reduce(
      (acc, d) => {
        const f = d.features[index];
        if (f) {
          acc.exposed += f.exposed;
          acc.attempted += f.attempted;
          acc.succeeded += f.succeeded;
          acc.failed += f.failed;
        }
        return acc;
      },
      { exposed: 0, attempted: 0, succeeded: 0, failed: 0 },
    );
    const accounts = snapshot.periods[range][index] ?? { users: 0, repeat: 0, activeDays: 0 };
    return {
      ...feature,
      ...totals,
      accounts,
      dailyAverage: complete.length ? totals.succeeded / complete.length : null,
      adoption: totals.exposed ? totals.succeeded / totals.exposed : null,
      repeatRate: accounts.users ? accounts.repeat / accounts.users : null,
    };
  }).sort((a, b) => (b.dailyAverage ?? -1) - (a.dailyAverage ?? -1));
  const visitorDays = complete.filter((d) => d.visitors != null);
  const mean = (key: 'accounts' | 'browsers') =>
    complete.length ? complete.reduce((s, d) => s + d[key]!, 0) / complete.length : null;
  return {
    days,
    today: days.at(-1)!,
    completeDays: complete.length,
    features,
    averageAccounts: snapshot.identityMode === 'browser' ? null : mean('accounts'),
    averageBrowsers: mean('browsers'),
    completeVisitorDays: visitorDays.length,
    averageVisitors: visitorDays.length
      ? visitorDays.reduce((sum, d) => sum + d.visitors!, 0) / visitorDays.length : null,
  };
}
export function featureIndex(key: UsageFeature) {
  return USAGE_FEATURES.findIndex((f) => f.key === key);
}
