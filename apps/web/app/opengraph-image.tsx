import { ImageResponse } from 'next/og';
import { SITE_NAME, SITE_SOCIAL_ALT, SOCIAL_IMAGE_SIZE } from '@/lib/site-meta';
import { DEFAULT_ACCENT } from '@/lib/brand';
import { getBrandMarkDataUrl } from '@/lib/og/brand-mark';

export const alt = SITE_SOCIAL_ALT;
export const size = SOCIAL_IMAGE_SIZE;
export const contentType = 'image/png';

// A static brand illustration: no live counts, thumbnail fetches, or DB work.
// Next prerenders this once so sharing the home page serves a static PNG.
export default async function Image() {
  const mark = await getBrandMarkDataUrl();
  return new ImageResponse(
    <div style={{
      display: 'flex', width: '100%', height: '100%', position: 'relative',
      overflow: 'hidden', color: '#f5f2fc', background: '#0c0c13',
      backgroundImage: 'linear-gradient(115deg, #0c0c13 35%, #272039 100%)',
      padding: '56px 60px',
    }}>
      <div style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: 6, background: DEFAULT_ACCENT }} />
      <div style={{ display: 'flex', flexDirection: 'column', width: 640, flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
          <img src={mark} alt="" width={66} height={66} />
          <span style={{ fontSize: 62, fontWeight: 700, letterSpacing: -2 }}>{SITE_NAME}</span>
        </div>
        <div style={{ display: 'flex', marginTop: 60, color: DEFAULT_ACCENT, fontSize: 18, letterSpacing: 3 }}>
          FAN BUILT. FOR VSPO!
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', marginTop: 18, fontSize: 66, fontWeight: 700, letterSpacing: -2, lineHeight: 1.08 }}>
          <span>Your favorites.</span>
          <span>All in one place.</span>
        </div>
        <div style={{ display: 'flex', marginTop: 26, color: '#bdb6ce', fontSize: 24 }}>
          Live streams, multiview, clips & music.
        </div>
        <div style={{ display: 'flex', marginTop: 'auto', alignItems: 'center', gap: 12, fontSize: 22, color: DEFAULT_ACCENT }}>
          <span>vspodex.app</span><span style={{ color: '#797184' }}>↗</span>
        </div>
      </div>
      <div style={{
        position: 'absolute', top: 103, right: 56, width: 398, height: 434,
        display: 'flex', flexDirection: 'column', padding: 22,
        border: '1px solid #5a4a76', borderRadius: 28, background: '#17141f',
        boxShadow: '0 24px 64px #00000066', transform: 'rotate(-4deg)',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 20 }}>
          <div style={{ display: 'flex', gap: 7 }}>
            {['#725f8c', '#514260', '#3c324a'].map((color) => (
              <div key={color} style={{ width: 8, height: 8, borderRadius: 10, background: color }} />
            ))}
          </div>
          <span style={{ color: '#c5b2e1', fontSize: 17 }}>Your VSpo! companion</span>
        </div>
        <div style={{
          display: 'flex', position: 'relative', alignItems: 'center', justifyContent: 'center',
          height: 218, flexShrink: 0, borderRadius: 16, overflow: 'hidden',
          backgroundImage: 'linear-gradient(135deg, #332845, #201b2c)',
          border: '1px solid #514060',
        }}>
          <div style={{ position: 'absolute', width: 248, height: 248, borderRadius: 140, border: '1px solid #75628d', opacity: 0.35 }} />
          <div style={{ position: 'absolute', width: 310, height: 310, borderRadius: 180, border: '1px solid #75628d', opacity: 0.2 }} />
          <img src={mark} alt="" width={170} height={170} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, position: 'absolute', left: 14, top: 14, padding: '6px 10px', background: '#211724', borderRadius: 7, fontSize: 13, color: '#ffa6c0' }}>
            <span style={{ width: 6, height: 6, background: '#ff719f', borderRadius: 6 }} />LIVE STREAMS
          </div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 16, gap: 9 }}>
          {['Multiview', 'Clips', 'Music'].map((label, i) => (
            <div key={label} style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', gap: 10, height: 99, flex: 1, background: '#231d2f', borderRadius: 12, border: '1px solid #3b304b', fontSize: 17, color: '#d2c2e8' }}>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 4, height: 26 }}>
                {[0, 1, 2].map((bar) => (
                  <div key={bar} style={{ width: i === 0 ? 13 : 7, height: i === 0 ? 20 : [14, 26, 19][(bar + i) % 3], borderRadius: 3, background: DEFAULT_ACCENT, opacity: 1 - bar * 0.18 }} />
                ))}
              </div>
              <span>{label}</span>
            </div>
          ))}
        </div>
      </div>
    </div>,
    SOCIAL_IMAGE_SIZE,
  );
}
