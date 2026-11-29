/** Public identity only. Keep persisted storage keys and package names stable. */
export const SITE_NAME = 'VspoDex';
export const CANONICAL_SITE_URL = 'https://www.vspodex.app';
// Feed GUIDs and calendar UIDs are identities, not navigable branding. Freeze
// their original namespace so a domain change does not duplicate subscriptions.
export const FEED_ID_ORIGIN = 'https://tsubaki-sable.vercel.app';
export const DEFAULT_ACCENT = '#b59ae8';
export const BRAND_MARK_PATH = '/brand/vspodex-mark.png';
export const BRAND_ICON_PATH = '/brand/vspodex-icon-32.png';
export const BRAND_APPLE_ICON_PATH = '/brand/vspodex-apple-180.png';
