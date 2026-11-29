import Link from 'next/link';
import { translate, type Locale } from '@/lib/i18n';

/**
 * The 404 body every not-found boundary renders — `app/[locale]/`,
 * `app/(account)/` and the root — so the three stay one design. Pure: no
 * hooks, no request reads, so it renders from a server component (the two
 * segment boundaries resolve the locale server-side) and from the root
 * boundary's client island alike.
 */
export function NotFoundView({ locale }: { locale: Locale }) {
  return (
    <div className="ts-not-found">
      <p className="ts-not-found__code">404</p>
      {/* The page's heading: the "404" above is decoration, this says what
          happened. Styled as before — an <h1> only for the document outline. */}
      <h1 className="ts-not-found__message">{translate(locale, 'notFound.message')}</h1>
      <div className="ts-not-found__actions">
        <Link href="/" className="ts-button-primary">
          {translate(locale, 'notFound.home')}
        </Link>
      </div>
      <div className="ts-not-found__links">
        <Link href="/channels" className="ts-link">
          {translate(locale, 'notFound.browseChannels')} →
        </Link>
        <Link href="/streams/upcoming" className="ts-link">
          {translate(locale, 'notFound.viewUpcoming')} →
        </Link>
      </div>
    </div>
  );
}
