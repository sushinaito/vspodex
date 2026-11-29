'use client';

import { useEffect, useId, useRef, useState } from 'react';

/**
 * Liquid-glass refraction layer, after aave.com's "Building glass for the
 * web": an SVG feDisplacementMap driven by a displacement map generated
 * from the surface's shape. The map's red/green channels encode how far
 * each backdrop pixel bends horizontally/vertically; a bezel band along
 * the rounded-rect edge bends light like the rim of a lens while the
 * interior stays neutral.
 *
 * Drop one of these as the first child of a positioned surface that has
 * the `ts-glass` class (the host must be positioned — sticky/fixed/etc. —
 * so this absolutely-inset layer tracks its box). The layer carries the
 * CSS fallback `backdrop-filter: blur() saturate()` from `.ts-glass__layer`;
 * when the engine can actually render SVG filters inside backdrop-filter
 * (Chromium only — Safari and Firefox parse `url()` there but drop the
 * whole declaration at paint time) it upgrades itself to refraction.
 */

interface GlassBackdropProps {
  /**
   * Lens corner radius in px. Defaults to the host's computed
   * border-top-left-radius (px values only).
   */
  radius?: number;
  /** Width in px of the refractive bezel band along the edges. */
  bezel?: number;
  /** Peak displacement in px at the outermost edge of the bezel. */
  strength?: number;
  /** Frost blur in px layered on top of refraction (Chromium path only). */
  blur?: number;
  saturate?: number;
}

interface LensShape {
  w: number;
  h: number;
  r: number;
}

function supportsSvgBackdrop(): boolean {
  if (typeof CSS === 'undefined' || !CSS.supports('backdrop-filter', 'url(#g)')) {
    return false;
  }
  if (window.matchMedia('(prefers-reduced-transparency: reduce)').matches) {
    return false;
  }
  const nav = navigator as Navigator & {
    userAgentData?: { brands?: { brand: string }[] };
  };
  return nav.userAgentData?.brands?.some((b) => b.brand === 'Chromium') ?? false;
}

/**
 * Rasterize the displacement map for a w×h rounded-rect lens. Neutral is
 * 128 in both channels (no displacement); within `bezel` px of the edge,
 * pixels sample outward along the rounded-rect normal with a circular
 * lens falloff. The map has four-fold symmetry, so only the top-left
 * quadrant is computed and each pixel is written into all four quadrants,
 * negating X displacement across the vertical axis and Y across the
 * horizontal one.
 */
function buildDisplacementMap(w: number, h: number, radius: number, bezel: number): string | null {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const img = ctx.createImageData(w, h);
  const data = img.data;
  const cx = w / 2;
  const cy = h / 2;
  const r = Math.max(0, Math.min(radius, Math.min(cx, cy)));
  const band = Math.max(1, Math.min(bezel, Math.min(cx, cy)));

  const put = (x: number, y: number, red: number, green: number) => {
    const i = (y * w + x) * 4;
    data[i] = red;
    data[i + 1] = green;
    data[i + 2] = 128;
    data[i + 3] = 255;
  };

  const halfW = Math.ceil(cx);
  const halfH = Math.ceil(cy);
  for (let y = 0; y < halfH; y++) {
    for (let x = 0; x < halfW; x++) {
      // Signed distance from the pixel centre to the rounded-rect edge,
      // in quadrant coordinates where +p points toward the top-left.
      const px = cx - (x + 0.5);
      const py = cy - (y + 0.5);
      const qx = px - (cx - r);
      const qy = py - (cy - r);

      let depth: number; // distance inside the edge; < 0 outside the lens
      let nx = 0; // outward normal in quadrant coordinates
      let ny = 0;
      if (qx > 0 && qy > 0) {
        const len = Math.hypot(qx, qy);
        depth = r - len;
        if (len > 0) {
          nx = qx / len;
          ny = qy / len;
        }
      } else if (qx > qy) {
        depth = r - qx;
        nx = 1;
      } else {
        depth = r - qy;
        ny = 1;
      }

      let red = 128;
      let green = 128;
      if (depth >= 0 && depth < band) {
        const t = 1 - depth / band;
        // Circular lens profile: flat in the interior, bending hardest
        // at the very rim.
        const m = 1 - Math.sqrt(Math.max(0, 1 - t * t));
        red = Math.round(128 - nx * m * 127);
        green = Math.round(128 - ny * m * 127);
      }

      const xr = w - 1 - x;
      const yb = h - 1 - y;
      put(x, y, red, green);
      put(xr, y, 256 - red, green);
      put(x, yb, red, 256 - green);
      put(xr, yb, 256 - red, 256 - green);
    }
  }

  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

export function GlassBackdrop({
  radius,
  bezel = 12,
  strength = 18,
  blur = 10,
  saturate = 1.5,
}: GlassBackdropProps) {
  const ref = useRef<HTMLDivElement>(null);
  const shapeRef = useRef<LensShape | null>(null);
  const [active, setActive] = useState(false);
  const [map, setMap] = useState<{ href: string; w: number; h: number } | null>(null);
  const filterId = 'ts-glass-' + useId().replace(/[^a-zA-Z0-9_-]/g, '');

  useEffect(() => {
    if (!supportsSvgBackdrop()) return;
    const el = ref.current;
    if (!el) return;
    setActive(true);

    let frame = 0;
    const regenerate = () => {
      frame = 0;
      const rect = el.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      if (w < 4 || h < 4) return;
      const host = el.parentElement;
      const hostRadius =
        radius ?? (host ? parseFloat(getComputedStyle(host).borderTopLeftRadius) || 0 : 0);
      const prev = shapeRef.current;
      // Regenerate only when the glass changes shape, never when it
      // merely changes place.
      if (prev && prev.w === w && prev.h === h && prev.r === hostRadius) return;
      const href = buildDisplacementMap(w, h, hostRadius, bezel);
      if (!href) return;
      shapeRef.current = { w, h, r: hostRadius };
      setMap({ href, w, h });
    };

    const observer = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(regenerate);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [radius, bezel]);

  const refracting = active && map !== null;

  return (
    <div
      ref={ref}
      className="ts-glass__layer"
      aria-hidden
      style={
        refracting
          ? { backdropFilter: `url("#${filterId}") blur(${blur}px) saturate(${saturate})` }
          : undefined
      }
    >
      {refracting && (
        <svg width="0" height="0" aria-hidden focusable="false">
          <filter
            id={filterId}
            x="0"
            y="0"
            width="100%"
            height="100%"
            colorInterpolationFilters="sRGB"
            primitiveUnits="userSpaceOnUse"
          >
            <feImage
              href={map.href}
              x="0"
              y="0"
              width={map.w}
              height={map.h}
              preserveAspectRatio="none"
              result="ts-glass-map"
            />
            <feDisplacementMap
              in="SourceGraphic"
              in2="ts-glass-map"
              scale={strength * 2}
              xChannelSelector="R"
              yChannelSelector="G"
            />
          </filter>
        </svg>
      )}
    </div>
  );
}
