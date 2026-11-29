import type { Metadata } from 'next';
import Link from 'next/link';
import { translate } from '@/lib/i18n';
import { localeFromParams } from '@/lib/i18n-route';
import { tFor } from '@/lib/i18n-server';
import { LegalContactForm, LegalContactLink } from '@/components/legal-contact';
import { formatLegalDate, getLegalContactEmail, legalGap, legalStop } from '@/lib/legal-text';

/**
 * Prerendered per locale and served from the CDN.
 *
 * `force-static` is deliberate rather than incidental: Next will not infer
 * static rendering for a route under a dynamic segment on its own (verified
 * 2026-08-21 — `generateStaticParams`, `dynamicParams: false` and a bare
 * `revalidate` all still produced a dynamic route; only this declaration
 * prerendered the four locales). It also acts as a guard, because a dynamic
 * read added to this page later will fail the build instead of quietly
 * un-caching the route.
 */
export const dynamic = 'force-static';


export async function generateMetadata(
  { params }: { params: Promise<{ locale: string }> },
): Promise<Metadata> {
  const locale = await localeFromParams(params);
  return {
    title: translate(locale, 'terms.title'),
    description: translate(locale, 'terms.metaDescription'),
  };
}

const LAST_UPDATED = '2026-11-29';
const YOUTUBE_TERMS_URL = 'https://www.youtube.com/t/terms';

export default async function TermsPage(
  { params }: { params: Promise<{ locale: string }> },
) {
  const locale = await localeFromParams(params);
  const t = tFor(locale);
  const gap = legalGap(locale);
  const stop = legalStop(locale);

  const email = getLegalContactEmail();
  const contact = <LegalContactLink locale={locale} email={email} />;

  return (
    <div className="ts-page">
      <article className="mx-auto max-w-3xl space-y-8 text-sm leading-7 text-[hsl(var(--foreground))]">
        <header className="space-y-3">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
            {t('terms.kicker')}
          </p>
          <h1 className="font-display text-3xl font-semibold text-[var(--ts-accent-text)]">{t('terms.title')}</h1>
          <p className="text-[hsl(var(--muted-foreground))]">
            {t('terms.lastUpdated', { date: formatLegalDate(LAST_UPDATED, locale) })}
          </p>
        </header>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.agreementTitle')}</h2>
          <p>
            {t('terms.agreementBodyPrefix')}{gap}
            <Link href="/privacy" className="ts-link">
              {t('terms.privacyLink')}
            </Link>
            {t('terms.agreementBodyMiddle')}{' '}
            <a href={YOUTUBE_TERMS_URL} className="ts-link" rel="noopener noreferrer">
              {t('terms.youtubeTermsLabel')}
            </a>
            {t('terms.agreementBodySuffix')}
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.eligibilityTitle')}</h2>
          <p>{t('terms.eligibilityBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.serviceTitle')}</h2>
          <p>{t('terms.serviceBody1')}</p>
          <p>{t('terms.serviceBody2')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.responsibilitiesTitle')}</h2>
          <p>{t('terms.responsibilitiesBody1')}</p>
          <p>{t('terms.responsibilitiesBody2')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.userContentTitle')}</h2>
          <p>{t('terms.userContentBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.dmcaTitle')}</h2>
          <p>
            {t('terms.dmcaBody')}{gap}{contact}{stop}
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.warrantiesTitle')}</h2>
          <p>{t('terms.warrantiesBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.liabilityTitle')}</h2>
          <p>{t('terms.liabilityBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.governingLawTitle')}</h2>
          <p>{t('terms.governingLawBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.terminationTitle')}</h2>
          <p>{t('terms.terminationBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.severabilityTitle')}</h2>
          <p>{t('terms.severabilityBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.changesTitle')}</h2>
          <p>{t('terms.changesBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('terms.contactTitle')}</h2>
          <p>
            {t('terms.contactBody')}{gap}{contact}{stop}
          </p>
        </section>
        <LegalContactForm locale={locale} email={email} pagePath="/terms" />
      </article>
    </div>
  );
}
