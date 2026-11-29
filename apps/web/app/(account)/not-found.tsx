import { NotFoundView } from '@/components/not-found-view';
import { getRequestLocale } from '@/lib/i18n-server';

/**
 * `notFound()` thrown by an account route (an unknown shared-playlist token,
 * for instance) renders here, inside the account layout's chrome. This
 * segment is dynamic by design, so resolving the locale from the cookie is
 * free — see app/(account)/layout.tsx.
 */
export default async function NotFound() {
  const locale = await getRequestLocale();
  return <NotFoundView locale={locale} />;
}
