import { ImageResponse } from 'next/og';
import { getStreamPreviewThumbnail } from '@/lib/og/queries';
import { decodeRouteParam } from '@/lib/route-params';
import { pickOgThumbnail } from '@/lib/og/stream-thumb';
import { SITE_NAME, DEFAULT_ACCENT } from '@/lib/brand';
import { getBrandMarkDataUrl } from '@/lib/og/brand-mark';

// Exactly 16:9 — deliberately NOT the 1200×630 SOCIAL_IMAGE_SIZE the root card
// uses. Both platforms hand us a 16:9 frame, so 630 (1.905:1) would cover-crop
// ~7% of the height off a thumbnail whose subject and caption text sit at the
// very edges. At 675 the source lands pixel-for-pixel, which is what "same as
// the original YouTube link" means. Discord and X both render this aspect
// full-bleed; X only starts cropping past 2:1.
const CARD_SIZE = { width: 1200, height: 675 };

export const alt = `${SITE_NAME} — stream preview`;
export const size = CARD_SIZE;
export const contentType = 'image/png';

interface ImageProps {
  params: Promise<{ platform: string; videoId: string }>;
}

// Discord/Twitter/Slack scrape once and cache on their own side, so this only
// has to survive the first hit per URL. A 10-minute shared cache keeps a
// popular link from re-rendering the composite on every crawler retry while
// still letting a live stream's thumbnail refresh within the broadcast, and
// bounds how long a hidden stream's card outlives its moderation (the
// thumbnail lookup is visibility-filtered SQL; cloudflare/response-cache.mjs
// caps its copy at this TTL and nothing purges it).
const CACHE_CONTROL = 'public, max-age=0, s-maxage=600, stale-while-revalidate=86400';

/**
 * Why this route exists rather than just pointing `og:image` at a bigger
 * variant: the badge. A raw `i.ytimg.com` URL gives a reader no signal that the
 * link is ours, so the card has to be composited. Variant selection (and the
 * letterbox problem it solves) lives in `pickOgThumbnail`.
 */
export default async function Image({ params }: ImageProps) {
  const { platform, videoId: rawVideoId } = await params;
  const videoId = decodeRouteParam(rawVideoId);

  let thumbnailUrl: string | null = null;
  if (platform === 'youtube' || platform === 'twitch') {
    thumbnailUrl = await getStreamPreviewThumbnail(platform, videoId);
  }

  const thumb = await pickOgThumbnail(thumbnailUrl);
  const mark = await getBrandMarkDataUrl();

  return new ImageResponse(
    (
      <div
        style={{
          background: '#0a0a0f',
          display: 'flex',
          height: '100%',
          overflow: 'hidden',
          position: 'relative',
          width: '100%',
        }}
      >
        {thumb ? (
          <img
            alt=""
            height={CARD_SIZE.height}
            src={thumb}
            style={{
              // A 16:9 source lands 1:1 here. `cover` only bites on the
              // 4:3 `hqdefault` fallback, where it crops the baked-in black
              // bars away instead of embedding them in the card.
              objectFit: 'cover',
              objectPosition: 'center',
            }}
            width={CARD_SIZE.width}
          />
        ) : (
          // Missing or unsafe thumbnail (including expiring Twitch VOD
          // assets). Fall back to the branded panel.
          <div
            style={{
              alignItems: 'center',
              background: 'linear-gradient(135deg, #20172f 0%, #0a0a0f 55%, #302143 100%)',
              color: DEFAULT_ACCENT,
              display: 'flex',
              gap: 32,
              fontSize: 96,
              fontWeight: 800,
              height: '100%',
              justifyContent: 'center',
              width: '100%',
            }}
          >
            <img alt="" height={200} src={mark} width={200} />
            <span>{SITE_NAME}</span>
          </div>
        )}

        {/* Bottom scrim so the badge stays legible over a bright thumbnail. */}
        <div
          style={{
            background: 'linear-gradient(to top, rgba(6,6,10,0.86) 0%, rgba(6,6,10,0) 100%)',
            bottom: 0,
            display: 'flex',
            height: 200,
            left: 0,
            position: 'absolute',
            right: 0,
          }}
        />

        {/* The Latin wordmark uses Satori's bundled font; the flower is local.
            Suppressed on the fallback panel, which already shows both. */}
        {thumb && (
        <div
          style={{
            alignItems: 'center',
            background: 'rgba(10,10,15,0.82)',
            border: '2px solid rgba(255,255,255,0.20)',
            borderRadius: 26,
            bottom: 40,
            boxShadow: '0 18px 44px rgba(0,0,0,0.45)',
            display: 'flex',
            color: DEFAULT_ACCENT,
            fontSize: 42,
            fontWeight: 800,
            gap: 14,
            padding: '18px 30px',
            position: 'absolute',
            right: 40,
          }}
        >
          <img alt="" height={54} src={mark} width={54} />
          <span>{SITE_NAME}</span>
        </div>
        )}
      </div>
    ),
    { ...CARD_SIZE, headers: { 'cache-control': CACHE_CONTROL } },
  );
}
