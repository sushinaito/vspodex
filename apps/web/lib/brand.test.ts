import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { BRAND_MARK_PATH, BRAND_ICON_PATH, BRAND_APPLE_ICON_PATH, CANONICAL_SITE_URL } from './brand';
import { getSiteUrl, siteUrl } from './site-meta';

afterEach(() => vi.unstubAllEnvs());

it('uses the public domain for canonical and shared URLs even on generated deployments', () => {
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', '');
  vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'tsubaki-sable.vercel.app');
  vi.stubEnv('VERCEL_URL', 'tsubaki-preview.vercel.app');
  expect(getSiteUrl()).toBe(CANONICAL_SITE_URL);
  expect(siteUrl('/playlist/shared/token')).toBe(`${CANONICAL_SITE_URL}/playlist/shared/token`);
});

it('retains explicit development origins and normalizes trailing slashes', () => {
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', ' http://localhost:3107/ ');
  expect(siteUrl('/music')).toBe('http://localhost:3107/music');
});

it('ships correctly sized install icons and a bounded static chrome mark', () => {
  const app: { icons: { src: string; sizes: string }[] } = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8'));
  for (const icon of app.icons) {
    const png = readFileSync(`public${icon.src}`);
    const size = Number(icon.sizes.split('x')[0]);
    expect(png.readUInt32BE(16)).toBe(size);
    expect(png.readUInt32BE(20)).toBe(size);
    expect(png.byteLength).toBeLessThan(80_000);
  }
  for (const [path, size] of [[BRAND_MARK_PATH, 96], [BRAND_ICON_PATH, 32], [BRAND_APPLE_ICON_PATH, 180]] as const) {
    const png = readFileSync(`public${path}`);
    expect(png.readUInt32BE(16)).toBe(size);
    expect(png.readUInt32BE(20)).toBe(size);
  }
  expect(readFileSync(`public${BRAND_MARK_PATH}`).byteLength).toBeLessThan(6_000);
});

it('ships bounded 1200x630 static localized brand OG PNGs in public/brand for 0-CPU Workers ASSETS delivery', () => {
  for (const locale of ['zh-Hant', 'ja', 'en'] as const) {
    const png = readFileSync(`public/brand/og-${locale}.png`);
    expect(png.subarray(0, 8).toString('hex'), locale).toBe('89504e470d0a1a0a');
    expect(png.readUInt32BE(16), locale).toBe(1200);
    expect(png.readUInt32BE(20), locale).toBe(630);
    expect(png.subarray(-8, -4).toString(), locale).toBe('IEND');
    expect(png.byteLength, locale).toBeLessThan(160_000);
  }
});
