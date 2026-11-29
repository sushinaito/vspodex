import type { MetadataRoute } from 'next';
import { getSiteUrl } from '@/lib/site-meta';
import { SEO_ENTRY_LOCALES, SEO_ENTRY_PATHS, localizedEntryPath } from '@/lib/seo-entry-routes.mjs';

// The owner chose entry-page discovery over the channel/1,000-stream long tail.
// Pure configuration: no database reads or fabricated last-modified timestamps.
export const dynamic = 'force-static';

export default function sitemap(): MetadataRoute.Sitemap {
  const origin = getSiteUrl();
  return SEO_ENTRY_PATHS.flatMap((path) => {
    const languages = Object.fromEntries([
      ...SEO_ENTRY_LOCALES.map((locale) => [locale, `${origin}${localizedEntryPath(locale, path)}`]),
      ['x-default', `${origin}${path}`],
    ]);
    return SEO_ENTRY_LOCALES.map((locale) => ({
      url: `${origin}${localizedEntryPath(locale, path)}`,
      alternates: { languages },
    }));
  });
}
