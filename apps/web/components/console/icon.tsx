/**
 * Console-redesign icon set — small inline SVGs keyed by name. Paths sourced
 * from the design prototype (`prototype/primitives.jsx`). Inline SVG so we
 * don't pull in an icon library; the set is small enough that the bundled
 * paths are cheaper than a runtime dependency.
 */

import type { SVGProps } from 'react';

type IconName =
  | 'captions'
  | 'play'
  | 'pause'
  | 'skipBack'
  | 'skipForward'
  | 'shuffle'
  | 'repeat'
  | 'music'
  | 'volume'
  | 'plus'
  | 'check'
  | 'note'
  | 'star'
  | 'starF'
  | 'bell'
  | 'clock'
  | 'history'
  | 'eye'
  | 'list'
  | 'grid'
  | 'mosaic'
  | 'scissors'
  | 'chevR'
  | 'chevL'
  | 'chevD'
  | 'chevU'
  | 'x'
  | 'search'
  | 'filter'
  | 'youtube'
  | 'twitch'
  | 'xLogo'
  | 'dots'
  | 'menu'
  | 'sliders'
  | 'link'
  | 'tag'
  | 'signOut'
  | 'megaphone'
  | 'globe'
  | 'trophy'
  | 'news';

interface Props extends Omit<SVGProps<SVGSVGElement>, 'name' | 'stroke'> {
  name: IconName;
  size?: number;
  /** Stroke width passed through to `strokeWidth` on the SVG. */
  stroke?: number;
}

export function Icon({ name, size = 14, stroke = 1.6, ...rest }: Props) {
  const props: SVGProps<SVGSVGElement> = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: stroke,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    style: { flex: '0 0 auto' },
    'aria-hidden': true,
    ...rest,
  };
  switch (name) {
    case 'captions':
      return <svg {...props}><rect x="3" y="5" width="18" height="14" rx="3" /><path d="M7 10h4m2 0h4M7 14h2m3 0h5" /></svg>;
    case 'play':
      return (
        <svg {...props}>
          <path d="M6 4l14 8-14 8z" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'pause':
      return (
        <svg {...props}>
          <path d="M7 5h3v14H7zM14 5h3v14h-3z" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'skipBack':
      return (
        <svg {...props}>
          <path d="M19 5 9 12l10 7V5z" fill="currentColor" stroke="none" />
          <path d="M5 5v14" />
        </svg>
      );
    case 'skipForward':
      return (
        <svg {...props}>
          <path d="m5 5 10 7-10 7V5z" fill="currentColor" stroke="none" />
          <path d="M19 5v14" />
        </svg>
      );
    case 'shuffle':
      return (
        <svg {...props} viewBox="3 3 18 18">
          <path
            d="M10.59 9.17 5.41 4 4 5.41l5.17 5.17 1.42-1.41ZM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5Zm.33 9.41-1.41 1.41 3.13 3.14L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13Z"
            fill="currentColor"
            stroke="none"
          />
        </svg>
      );
    case 'repeat':
      return (
        <svg {...props}>
          <path d="M17 2l4 4-4 4" />
          <path d="M3 11V9a3 3 0 0 1 3-3h15" />
          <path d="M7 22l-4-4 4-4" />
          <path d="M21 13v2a3 3 0 0 1-3 3H3" />
        </svg>
      );
    case 'music':
      return (
        <svg {...props}>
          <path d="M9 18V5l10-2v13" />
          <circle cx="6" cy="18" r="3" />
          <circle cx="16" cy="16" r="3" />
        </svg>
      );
    case 'volume':
      return (
        <svg {...props} viewBox="2 2 20 20">
          <path
            d="M3 9v6h4l5 5V4L7 9H3Zm13.5 3c0-1.8-1-3.3-2.5-4v8c1.5-.7 2.5-2.2 2.5-4ZM14 3.2v2.1c2.9.9 5 3.5 5 6.7s-2.1 5.8-5 6.7v2.1c4-.9 7-4.5 7-8.8s-3-7.9-7-8.8Z"
            fill="currentColor"
            stroke="none"
          />
        </svg>
      );
    case 'plus':
      return (
        <svg {...props}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    case 'check':
      return (
        <svg {...props}>
          <path d="m5 12 5 5L20 7" />
        </svg>
      );
    case 'note':
      // Folded note, deliberately WITHOUT the add-plus the watch-page
      // notes button carries: the sidebar item navigates to the list, it
      // does not compose. The plus is also unrenderable here — the rail
      // draws icons at 13px, and at that size it collapses into a grey
      // blob while this two-path version stays crisp.
      return (
        <svg {...props}>
          <path d="M5 3h14a2 2 0 0 1 2 2v9l-7 7H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" />
          <path d="M21 14h-5a2 2 0 0 0-2 2v5" />
        </svg>
      );
    case 'star':
      return (
        <svg {...props}>
          <path d="m12 3 2.7 6 6.3.6-4.8 4.4 1.4 6.3L12 17l-5.6 3.3 1.4-6.3L3 9.6 9.3 9z" />
        </svg>
      );
    case 'starF':
      return (
        <svg {...props}>
          <path
            d="m12 3 2.7 6 6.3.6-4.8 4.4 1.4 6.3L12 17l-5.6 3.3 1.4-6.3L3 9.6 9.3 9z"
            fill="currentColor"
          />
        </svg>
      );
    case 'globe':
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18" />
          <path d="M12 3a14.5 14.5 0 0 1 0 18a14.5 14.5 0 0 1 0-18" />
        </svg>
      );
    case 'megaphone':
      return (
        <svg {...props}>
          <path d="M3 11l18-5v12L3 14v-3z" />
          <path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" />
        </svg>
      );
    case 'bell':
      return (
        <svg {...props}>
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10 21a2 2 0 0 0 4 0" />
        </svg>
      );
    // Folded newspaper — the news & events page (/events).
    case 'news':
      return (
        <svg {...props}>
          <path d="M4 5h12v13a2 2 0 0 0 2 2H6a2 2 0 0 1-2-2V5z" />
          <path d="M16 9h4v9a2 2 0 0 1-4 0" />
          <path d="M7.5 9h5M7.5 12.5h5M7.5 16h3" />
        </svg>
      );
    // Cup with handles. No nav item uses it since the CR Cup Apex #11 item was
    // removed; kept for a future campaign's item (docs/campaigns/README.md).
    case 'trophy':
      return (
        <svg {...props}>
          <path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4z" />
          <path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3" />
        </svg>
      );
    case 'clock':
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
      );
    // Clock face with a counter-clockwise arrow — the conventional "history"
    // mark (YouTube, Chrome, Material all use it). Deliberately not 'clock',
    // which Schedule owns: the rewind arrow and the open top-left of the dial
    // are what separate the two at 14px.
    case 'history':
      return (
        <svg {...props}>
          <path d="M3 3v5h5" />
          <path d="M3.05 13A9 9 0 1 0 6 5.3L3 8" />
          <path d="M12 7v5l4 2" />
        </svg>
      );
    case 'eye':
      return (
        <svg {...props}>
          <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      );
    case 'list':
      return (
        <svg {...props}>
          <path d="M8 6h13M8 12h13M8 18h13" />
          <circle cx="4" cy="6" r="1" fill="currentColor" />
          <circle cx="4" cy="12" r="1" fill="currentColor" />
          <circle cx="4" cy="18" r="1" fill="currentColor" />
        </svg>
      );
    case 'grid':
      return (
        <svg {...props}>
          <rect x="3" y="3" width="7" height="7" />
          <rect x="14" y="3" width="7" height="7" />
          <rect x="3" y="14" width="7" height="7" />
          <rect x="14" y="14" width="7" height="7" />
        </svg>
      );
    case 'scissors':
      // 切り抜き, literally. Deliberately shares no shape with `grid` or
      // `mosaic` — those two are both four-rectangle glyphs, so Clips and
      // All channels were near-indistinguishable at the 18px nav size.
      return (
        <svg {...props}>
          <circle cx="6" cy="18" r="2.6" />
          <circle cx="18" cy="18" r="2.6" />
          <path d="M7.9 16.1 18.5 4.5M16.1 16.1 5.5 4.5" />
        </svg>
      );
    case 'mosaic':
      return (
        <svg {...props}>
          <rect x="3" y="3" width="8" height="8" />
          <rect x="13" y="3" width="8" height="5" />
          <rect x="13" y="10" width="8" height="11" />
          <rect x="3" y="13" width="8" height="8" />
        </svg>
      );
    case 'chevR':
      return (
        <svg {...props}>
          <path d="m9 6 6 6-6 6" />
        </svg>
      );
    case 'chevL':
      return (
        <svg {...props}>
          <path d="m15 6-6 6 6 6" />
        </svg>
      );
    case 'chevD':
      return (
        <svg {...props}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      );
    case 'chevU':
      return (
        <svg {...props}>
          <path d="m18 15-6-6-6 6" />
        </svg>
      );
    case 'signOut':
      // Door with an out-arrow. Deliberately not a power symbol — that reads
      // as "shut down the app", not "leave this account".
      return (
        <svg {...props}>
          <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
          <path d="m16 17 5-5-5-5" />
          <path d="M21 12H9" />
        </svg>
      );
    case 'x':
      return (
        <svg {...props}>
          <path d="M6 6l12 12M18 6l-12 12" />
        </svg>
      );
    case 'search':
      return (
        <svg {...props}>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
      );
    case 'filter':
      return (
        <svg {...props}>
          <path d="M3 5h18l-7 9v6l-4-2v-4z" />
        </svg>
      );
    case 'youtube': {
      // Official YouTube icon. YouTube API Services branding rules require
      // the unmodified icon (red body + white triangle) at a minimum visible
      // height of 20px, so `size` is treated as the glyph height and clamped
      // to 20 regardless of what the call site asks for. The viewBox is
      // cropped to the glyph bounds so the rendered box equals the glyph.
      const ytHeight = Math.max(size, 20);
      const ytWidth = (ytHeight * 24) / 16.91;
      return (
        <svg
          width={ytWidth}
          height={ytHeight}
          viewBox="0 3.545 24 16.91"
          fill="none"
          style={{ flex: '0 0 auto' }}
          aria-hidden
          {...rest}
        >
          <path
            fill="#FF0000"
            d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814z"
          />
          <path fill="#FFFFFF" d="M9.545 15.568V8.432L15.818 12z" />
        </svg>
      );
    }
    case 'twitch': {
      // Match the official YouTube icon's rendered height so the two platform
      // glyphs line up wherever they appear interchangeably (stream cards,
      // channel badges, playlist rows). YouTube is clamped to a 20px min glyph
      // height for branding compliance; Twitch has no such rule, but we clamp
      // it the same way and crop the viewBox to the glyph bounds (x3–23, y3–21)
      // so the rendered box equals the visible glyph — a bare `size`-square box
      // left the Twitch mark ~half the height of the YouTube one.
      const twHeight = Math.max(size, 20);
      const twWidth = (twHeight * 20) / 18;
      return (
        <svg
          width={twWidth}
          height={twHeight}
          viewBox="3 3 20 18"
          fill="currentColor"
          stroke="none"
          style={{ flex: '0 0 auto' }}
          aria-hidden
          {...rest}
        >
          <path d="M3 3v15h5v3h3l3-3h4l5-5V3zm17 9-3 3h-5l-3 3v-3H6V5h14zm-5-5h-2v6h2zm-5 0H8v6h2z" />
        </svg>
      );
    }
    case 'xLogo':
      return (
        <svg {...props} fill="currentColor" stroke="none">
          <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
        </svg>
      );
    case 'dots':
      return (
        <svg {...props}>
          <circle cx="5" cy="12" r="1.5" fill="currentColor" />
          <circle cx="12" cy="12" r="1.5" fill="currentColor" />
          <circle cx="19" cy="12" r="1.5" fill="currentColor" />
        </svg>
      );
    case 'menu':
      return (
        <svg {...props}>
          <path d="M4 7h16M4 12h16M4 17h16" />
        </svg>
      );
    case 'sliders':
      return (
        <svg {...props}>
          <line x1="4" y1="7" x2="20" y2="7" />
          <circle cx="9" cy="7" r="2" />
          <line x1="4" y1="17" x2="20" y2="17" />
          <circle cx="15" cy="17" r="2" />
        </svg>
      );
    case 'tag':
      // The Categories entry. A tag rather than a folder or a fourth
      // rectangle glyph: `grid` (All channels) and `mosaic` already own the
      // four-box family, and at the rail's 13px a tag stays distinct from
      // both. Same 24px grid and 1.6 stroke as the rest of the set.
      return (
        <svg {...props}>
          <path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z" />
          <circle cx="7.5" cy="7.5" r="1.2" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'link':
      return (
        <svg {...props}>
          <path d="M10 14a3.5 3.5 0 0 0 5 0l3.5-3.5a3.5 3.5 0 1 0-5-5L12 7" />
          <path d="M14 10a3.5 3.5 0 0 0-5 0L5.5 13.5a3.5 3.5 0 0 0 5 5L12 17" />
        </svg>
      );
    default:
      return null;
  }
}

export function LiveDot({ size = 8 }: { size?: number }) {
  return <span className="ts-livedot" style={{ width: size, height: size }} aria-hidden />;
}
