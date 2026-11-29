import { z } from 'zod';
import { LOCALES, pickLocalizedText, type Locale } from '@/lib/i18n';

/**
 * Release-note shapes shared by the public /updates page, the admin editor
 * and the save actions. Rows live in `release_note` (migration 0104); `items`
 * is stored as JSON and validated here on every write, and leniently on read
 * so one bad item can never take the public page down.
 */

export const RELEASE_KINDS = ['new', 'improved', 'fixed'] as const;
export type ReleaseItemKind = (typeof RELEASE_KINDS)[number];

/** Any subset of the four locales; the page falls back to another one. */
export type LocalizedText = Partial<Record<Locale, string>>;

export type ReleaseItem = {
  kind: ReleaseItemKind;
  text: LocalizedText;
  /** On-site links, e.g. the streams a fix repaired. */
  links?: { href: string; label: LocalizedText }[];
  /** Before/after screenshots: legacy files under public/ or uploaded media. */
  compare?: { before: string; after: string };
};

export type ReleaseNote = {
  /** JST release date (YYYY-MM-DD); also the page anchor. */
  id: string;
  items: ReleaseItem[];
};

export const MAX_ITEMS = 30;
export const MAX_LINKS = 4;
const MAX_TEXT = 600;
const MAX_LABEL = 120;

const localized = (max: number) =>
  z
    .object(
      Object.fromEntries(LOCALES.map((l) => [l, z.string().max(max).optional()])) as Record<
        Locale,
        z.ZodOptional<z.ZodString>
      >,
    )
    .strict()
    .transform((value) => {
      // Drop blank locales so fallback picks a filled one.
      const out: LocalizedText = {};
      for (const l of LOCALES) {
        const v = value[l]?.trim();
        if (v) out[l] = v;
      }
      return out;
    })
    .refine((value) => Object.keys(value).length > 0, 'Fill in at least one language.');

const SITE_ORIGIN = 'https://site.invalid';
const LOCALE_SEGMENT = /^\/(?:en|ja|zh-hant|zh-hans)(?:\/|$)/i;

/**
 * Same-site, locale-neutral paths only: a locale prefix would override the
 * visitor's language, and absolute URLs would turn notes into outbound links.
 * Checked on the URL a browser would actually resolve, not the raw string:
 * `/\\host` becomes `https://host/`, and `/a/../ja/x` becomes `/ja/x`.
 */
export function isSafeSitePath(href: string): boolean {
  if (!href.startsWith('/') || href.startsWith('//')) return false;
  // Backslashes, whitespace and control characters are all re-interpreted.
  if (/[\\\s\u0000-\u001f\u007f<>"]/.test(href)) return false;
  let url: URL;
  try {
    url = new URL(href, SITE_ORIGIN);
  } catch {
    return false;
  }
  if (url.origin !== SITE_ORIGIN) return false;
  // Normalization must be a no-op: rejects dot segments, encoded traversal
  // and anything else the browser would silently rewrite.
  if (url.pathname + url.search + url.hash !== href) return false;
  if (/%2e|%2f|%5c/i.test(url.pathname)) return false;
  return !LOCALE_SEGMENT.test(url.pathname);
}
export const LEGACY_IMAGE = /^\/images\/updates\/[a-z0-9-]+\.webp$/;
/** Key shape the upload route writes: updates/<year>/<uuid>.webp */
export const UPLOAD_KEY = /^updates\/\d{4}\/[0-9a-f-]{36}\.webp$/;

/** Screenshot sources the page may render: repo files or our media origin. */
export function isAllowedImageSrc(src: string, mediaBaseUrl: string | undefined): boolean {
  if (LEGACY_IMAGE.test(src)) return true;
  if (!mediaBaseUrl) return false;
  const base = mediaBaseUrl.replace(/\/+$/, '');
  return src.startsWith(`${base}/`) && UPLOAD_KEY.test(src.slice(base.length + 1));
}

export function releaseItemSchema(mediaBaseUrl: string | undefined) {
  const image = z
    .string()
    .max(300)
    .refine((src) => isAllowedImageSrc(src, mediaBaseUrl), 'Use an uploaded screenshot.');
  return z
    .object({
      kind: z.enum(RELEASE_KINDS),
      text: localized(MAX_TEXT),
      links: z
        .array(
          z.object({
            href: z
              .string()
              .max(300)
              .refine(isSafeSitePath, 'Links must be site paths like /watch/…, without a language prefix.'),
            label: localized(MAX_LABEL),
          }),
        )
        .max(MAX_LINKS)
        .optional(),
      compare: z.object({ before: image, after: image }).optional(),
    })
    .transform(({ links, compare, ...rest }) => ({
      ...rest,
      ...(links && links.length > 0 ? { links } : {}),
      ...(compare ? { compare } : {}),
    }));
}

const RELEASE_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The database caps `pg_column_size(items)` at 64 KiB (migration 0104). Field
 * limits alone allow more (30 items × 4 × 600 chars), so bound the whole
 * release by its UTF-8 JSON size, leaving headroom for JSONB's own overhead.
 */
export const MAX_RELEASE_JSON_BYTES = 48 * 1024;
export const TOO_LARGE = 'This release is too large. Shorten the text or split it into another release.';

export function releaseJsonBytes(items: unknown): number {
  return new TextEncoder().encode(JSON.stringify(items)).length;
}

export function releaseInputSchema(mediaBaseUrl: string | undefined) {
  return z.object({
    releaseDate: z
      .string()
      .regex(RELEASE_DATE, 'Pick a date.')
      .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'Pick a valid date.'),
    items: z
      .array(releaseItemSchema(mediaBaseUrl))
      .min(1, 'Add at least one item.')
      .max(MAX_ITEMS)
      .refine((items) => releaseJsonBytes(items) <= MAX_RELEASE_JSON_BYTES, TOO_LARGE),
  });
}

/** Stored JSON → items, dropping anything malformed instead of throwing. */
export function parseStoredItems(raw: unknown, mediaBaseUrl: string | undefined): ReleaseItem[] {
  if (!Array.isArray(raw)) return [];
  const schema = releaseItemSchema(mediaBaseUrl);
  return raw.flatMap((item) => {
    const parsed = schema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

/** Visitor's language, else the shared fallback order (ja → zh-Hant → …). */
export function pickText(text: LocalizedText, locale: Locale): string {
  return pickLocalizedText(text as Record<string, string>, locale) ?? '';
}

/** Where `next dev` writes uploads (git-ignored), mirroring the R2 key layout. */
export const DEV_UPLOAD_BASE = '/images/updates/dev-uploads';

/**
 * Public media origin for uploaded screenshots: the R2 bucket's public URL in
 * deployed environments (unset until R2 is live), a local folder under dev.
 */
export function mediaBaseUrl(): string | undefined {
  const configured = process.env.UPDATES_MEDIA_BASE_URL?.trim();
  if (configured) return configured;
  return process.env.NODE_ENV === 'development' ? DEV_UPLOAD_BASE : undefined;
}

/**
 * Staging and production share the `release_note` table but not their Next
 * data/tag caches, so an edit made on staging would leave production serving
 * the old notes until its one-day expiry. Writes are therefore enabled only
 * where RELEASE_NOTES_EDITABLE=1 (production's wrangler vars) or under dev.
 */
export function releaseNotesEditable(): boolean {
  return process.env.RELEASE_NOTES_EDITABLE === '1' || process.env.NODE_ENV === 'development';
}

export const EDITING_DISABLED =
  'Release notes can be edited only in production: this environment shares the notes table but not the cache.';
