/**
 * Rewrite YouTube/Twitch image URLs to fetch a smaller variant from the
 * platform's own CDN. Avoids Vercel image optimization (free-tier quota) and
 * lets users download bytes proportional to the rendered size — not the 800px
 * channel avatar or 1280×720 thumbnail YouTube ships by default.
 *
 * All helpers are pure string transforms; if the URL doesn't match a known
 * pattern, the original is returned unchanged.
 */
import { canonicalizeYoutubeThumbUrl } from '@tsukimi/platform/youtube/thumbnail-url';

/**
 * Channel-avatar variants. Pass the rendered CSS size; the helper picks the
 * appropriate platform variant.
 *
 * - YouTube (`yt3.ggpht.com`, `yt3.googleusercontent.com`): URLs end with
 *   `=s<NUM>-…` — we replace the number.
 * - Twitch (`static-cdn.jtvnw.net/jtv_user_pictures/…-profile_image-WxH.png`):
 *   the size is in the filename — Twitch publishes 28, 50, 70, 150, 300, 600.
 */
export function avatarAt(url: string | null | undefined, size: number): string | null {
  if (!url) return null;
  if (url.includes('yt3.ggpht.com') || url.includes('yt3.googleusercontent.com')) {
    return url.replace(/=s\d+/, `=s${size}`);
  }
  if (url.includes('static-cdn.jtvnw.net')) {
    return url.replace(/-profile_image-\d+x\d+/, `-profile_image-${pickTwitchAvatar(size)}x${pickTwitchAvatar(size)}`);
  }
  if (url.startsWith('https://pbs.twimg.com/profile_images/')) {
    return url.replace(/_(?:normal|bigger|200x200|400x400)(\.\w+)$/, `_${pickXAvatar(size)}$1`);
  }
  return url;
}

function pickXAvatar(size: number): string {
  // X publishes exactly these square variants: 48, 73, 200 and 400 px.
  if (size <= 48) return 'normal';
  if (size <= 73) return 'bigger';
  if (size <= 200) return '200x200';
  return '400x400';
}

function pickTwitchAvatar(size: number): number {
  // Match to the closest published size (Twitch only serves these widths).
  if (size <= 28) return 28;
  if (size <= 50) return 50;
  if (size <= 70) return 70;
  if (size <= 150) return 150;
  if (size <= 300) return 300;
  return 600;
}

/**
 * Stream-thumbnail variants. Use the smallest variant that still looks crisp
 * at the rendered card width × DPR.
 *
 * - YouTube (`i.ytimg.com/vi/<id>/<variant>.jpg`): swaps the filename. `mq` is
 *   320×180 (true 16:9), `hq` is 480×360 (4:3 with letterbox → 480×270 visible),
 *   `sd` is 640×480 (4:3 with letterbox → 640×360 visible), `maxres` is
 *   1280×720 (true 16:9). Live streams use a `_live` suffix
 *   (e.g. `hqdefault_live.jpg`) which YouTube serves as a fresh frame; we
 *   preserve the suffix so the rewrite still hits the live variant.
 * - Twitch (`static-cdn.jtvnw.net/previews-ttv/…-WxH.jpg`): templated in the
 *   filename; Twitch is liberal about sizes but we stick to common ones.
 */
type ThumbVariant = 'mq' | 'hq' | 'sd' | 'maxres';

export function thumbAt(url: string | null | undefined, variant: ThumbVariant): string | null {
  if (!url) return null;
  // RSS stores i1–i4.ytimg.com; CSP img-src allows only i.ytimg.com.
  url = canonicalizeYoutubeThumbUrl(url);
  if (url.includes('i.ytimg.com')) {
    return url.replace(
      /\/(?:default|mqdefault|hqdefault|sddefault|maxresdefault)(_live)?\.jpg/,
      (_match, liveSuffix: string | undefined) => `/${variant}default${liveSuffix ?? ''}.jpg`,
    );
  }
  if (url.includes('static-cdn.jtvnw.net/previews-ttv')) {
    const sizes: Record<ThumbVariant, string> = {
      mq: '320x180',
      hq: '480x270',
      sd: '640x360',
      maxres: '1280x720',
    };
    return url.replace(/-\d+x\d+\.(jpg|png)$/i, `-${sizes[variant]}.$1`);
  }
  return url;
}
