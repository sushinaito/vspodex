import type { Metadata } from 'next';
import Link from 'next/link';
import { translate } from '@/lib/i18n';
import { localeFromParams } from '@/lib/i18n-route';
import { tFor } from '@/lib/i18n-server';
import { ProductUsageChoice } from '@/components/product-usage-choice';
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
    title: translate(locale, 'privacy.title'),
    description: translate(locale, 'privacy.metaDescription'),
  };
}

const LAST_UPDATED = '2026-11-29';
const GOOGLE_PRIVACY_URL = 'https://policies.google.com/privacy';
const GOOGLE_PERMISSIONS_URL = 'https://security.google.com/settings/security/permissions';

export default async function PrivacyPage(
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
            {t('privacy.kicker')}
          </p>
          <h1 className="font-display text-3xl font-semibold text-[var(--ts-accent-text)]">{t('privacy.title')}</h1>
          <p className="text-[hsl(var(--muted-foreground))]">
            {t('privacy.lastUpdated', { date: formatLegalDate(LAST_UPDATED, locale) })}
          </p>
        </header>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.overviewTitle')}</h2>
          <p>
            {t('privacy.overviewBody1')}{gap}
            <Link href="/terms" className="ts-link">
              {t('privacy.termsLink')}
            </Link>
            {t('privacy.overviewBody1Suffix')}
          </p>
          <p>
            {t('privacy.overviewBody2Prefix')}{gap}
            <a href={GOOGLE_PRIVACY_URL} className="ts-link" rel="noopener noreferrer">
              {GOOGLE_PRIVACY_URL}
            </a>
            {stop}
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.controllerTitle')}</h2>
          <p>
            {t('privacy.controllerBody')}{gap}{contact}{stop}
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.lawfulBasisTitle')}</h2>
          <p>{t('privacy.lawfulBasisBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.dataTitle')}</h2>
          <p>{t('privacy.dataBody1')}</p>
          <p>{t('privacy.dataBody2')}</p>
          <p>{t('privacy.dataBody3')}</p>
          <p>{t('privacy.chatData')}</p>
          <p>{t('privacy.feedbackData')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.useTitle')}</h2>
          <p>{t('privacy.useBody1')}</p>
          <p>{t('privacy.useBody2')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.sharingTitle')}</h2>
          <p>{t('privacy.sharingBody1')}</p>
          <p>{t('privacy.sharingBody2')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.ytApiTitle')}</h2>
          <p>{t('privacy.ytApiBody1')}</p>
          <p>{t('privacy.ytApiBody2')}</p>
          <p>{t('privacy.ytApiBody3')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.cookiesTitle')}</h2>
          <p>{t('privacy.cookiesBody1')}</p>
          <p>{t('privacy.cookiesBody2')}</p>
        </section>

        <ProductUsageChoice locale={locale}/>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.gdprRightsTitle')}</h2>
          <p>{t('privacy.gdprRightsBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.ccpaTitle')}</h2>
          <p>{t('privacy.ccpaBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.retentionTitle')}</h2>
          <p>{t('privacy.retentionBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.transfersTitle')}</h2>
          <p>{t('privacy.transfersBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.childrenTitle')}</h2>
          <p>{t('privacy.childrenBody')}</p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold text-[var(--ts-accent-text)]">{t('privacy.choicesTitle')}</h2>
          <p>
            {t('privacy.choicesBody1')}{' '}
            <a href={GOOGLE_PERMISSIONS_URL} className="ts-link" rel="noopener noreferrer">
              {GOOGLE_PERMISSIONS_URL}
            </a>
            {stop}
          </p>
          <p>
            {t('privacy.choicesBody2')}{gap}{contact}
            {t('privacy.choicesBody2Suffix')}
          </p>
        </section>
        <LegalContactForm locale={locale} email={email} pagePath="/privacy" />
      </article>
    </div>
  );
}
