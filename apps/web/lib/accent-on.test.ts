import { describe, expect, it } from 'vitest';
import { DEFAULT_ACCENT } from './brand';
import {
  ACCENT_ON_DARK,
  ACCENT_ON_LIGHT,
  accentLuminance,
  accentOn,
  contrastRatio,
} from './accent-on';

describe('accentLuminance', () => {
  it('matches the WCAG reference values at the extremes', () => {
    expect(accentLuminance('#000000')).toBeCloseTo(0, 6);
    expect(accentLuminance('#ffffff')).toBeCloseTo(1, 6);
  });

  it('computes the historical steel blue accent', () => {
    expect(accentLuminance('#b0c4de')).toBeCloseTo(0.5398, 4);
  });

  it('accepts a leading hash or not, and is case-insensitive', () => {
    expect(accentLuminance('B0C4DE')).toBeCloseTo(accentLuminance('#b0c4de')!, 12);
  });

  it('rejects anything that is not six-digit hex', () => {
    expect(accentLuminance('#fff')).toBeNull();
    expect(accentLuminance('rebeccapurple')).toBeNull();
    expect(accentLuminance('')).toBeNull();
    expect(accentLuminance('#b0c4d')).toBeNull();
    expect(accentLuminance('#b0c4deff')).toBeNull();
  });
});

describe('accentOn', () => {
  it('keeps the VspoDex default legible on fills and dark/light surfaces', () => {
    expect(accentOn(DEFAULT_ACCENT)).toBe(ACCENT_ON_DARK);
    expect(contrastRatio(DEFAULT_ACCENT, '#1c1c20')!).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(DEFAULT_ACCENT, accentOn(DEFAULT_ACCENT))!).toBeGreaterThanOrEqual(4.5);
  });
  it('puts black on the default accent — the 1.78:1 regression this fixes', () => {
    expect(accentOn('#b0c4de')).toBe(ACCENT_ON_DARK);
    // What used to ship, and why it had to change.
    expect(contrastRatio('#ffffff', '#b0c4de')!).toBeCloseTo(1.78, 2);
    // What ships now.
    expect(contrastRatio(accentOn('#b0c4de'), '#b0c4de')!).toBeGreaterThan(4.5);
  });

  it('puts white on a dark accent', () => {
    expect(accentOn('#1d4ed8')).toBe(ACCENT_ON_LIGHT);
    expect(accentOn('#000000')).toBe(ACCENT_ON_LIGHT);
  });

  it('clears WCAG AA for every colour in the channel palette', () => {
    // components/console/palette.ts — these reach the same rules via --row-accent.
    const palette = [
      '#f02868', '#8b5cf6', '#f59e0b', '#22d3ee',
      '#10b981', '#fb7185', '#3b82f6', '#ec4899',
    ];
    for (const hex of palette) {
      expect(contrastRatio(accentOn(hex), hex)!).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('never drops below the 4.58:1 crossover, for any accent a user can pick', () => {
    // Exhaustive over a coarse RGB lattice: 16³ = 4096 accents spanning the cube.
    let worst = Infinity;
    let worstHex = '';
    for (let r = 0; r < 256; r += 17) {
      for (let g = 0; g < 256; g += 17) {
        for (let b = 0; b < 256; b += 17) {
          const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
          const ratio = contrastRatio(accentOn(hex), hex)!;
          if (ratio < worst) {
            worst = ratio;
            worstHex = hex;
          }
        }
      }
    }
    expect(worst, `worst accent was ${worstHex}`).toBeGreaterThanOrEqual(4.5);
  });

  it('falls back to black rather than returning nothing for bad input', () => {
    expect(accentOn('nonsense')).toBe(ACCENT_ON_DARK);
    expect(accentOn('')).toBe(ACCENT_ON_DARK);
  });
});
