import { cache } from 'react';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { getExternalLive, requestExternalLiveInterest } from '@/lib/external-live/queries';
import { localeFromParams } from '@/lib/i18n-route';
import { translate } from '@/lib/i18n';
import { ExternalLivePage } from './surface';

export const dynamic = 'force-dynamic';
export const maxDuration = 10;

/**
 * Request-scoped: `generateMetadata` and the page share one snapshot read, so
 * naming the streamer in the tab title costs no extra query.
 */
const loadExternalLive = cache((streamerId: string, platform: string) =>
  getExternalLive(streamerId, platform),
);

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; streamerId: string; platform: string }>;
}): Promise<Metadata> {
  const values = await params;
  const locale = await localeFromParams(params);
  const snapshot = await loadExternalLive(values.streamerId, values.platform).catch(() => null);
  return {
    title: snapshot
      ? translate(locale, 'watch.externalLiveTitle', { name: snapshot.displayName })
      : translate(locale, 'watch.externalLiveTitleFallback'),
    robots: { index: false, follow: false },
  };
}
export default async function Page({
  params,
}: {
  params: Promise<{ locale: string; streamerId: string; platform: string }>;
}) {
  const values = await params;
  const locale = await localeFromParams(params);
  const initial = await loadExternalLive(values.streamerId, values.platform);
  if (!initial) notFound();
  const interest = await requestExternalLiveInterest(values.streamerId, values.platform).catch(() => null);
  return (
    <ExternalLivePage
      key={`${initial.id}:${initial.platform}`}
      initial={initial}
      initialInterest={interest}
      locale={locale}
    />
  );
}
