import type { Locale } from './i18n';

/**
 * Helpers for rendering member metadata (generation, legacy sub-unit, branch).
 * Pure functions; safe to import from server components and client components.
 */

const GEN_LABELS_JP: Record<string, string> = {
  '1期': '1期生',
  '2期': '2期生',
  '3期': '3期生',
  '4期': '4期生',
  '5期': '5期生',
  '6期': '6期生',
  '7期': '7期生',
  transfer: '移籍組',
};

const GEN_LABELS_EN: Record<string, string> = {
  EN1: 'EN Wave 1',
  EN2: 'EN Wave 2',
  EN3: 'EN Wave 3',
  EN4: 'EN Wave 4',
};

export function generationLabel(gen: string | null | undefined): string | null {
  if (!gen) return null;
  return GEN_LABELS_JP[gen] ?? GEN_LABELS_EN[gen] ?? gen;
}

const TEAM_NAMES: Record<string, string> = {
  LVG: 'Lupinus Virtual Games',
  IBG: 'Iris Black Games',
  CRG: 'Cattleya Regina Games',
};
const TEAM_COLORS: Record<string, string> = {
  LVG: '#8a6dd6',
  IBG: '#1e2230',
  CRG: '#c9425a',
};

export function legacyTeamName(code: string | null | undefined): string | null {
  if (!code) return null;
  return TEAM_NAMES[code] ?? null;
}

export function legacyTeamColor(code: string | null | undefined): string | null {
  if (!code) return null;
  return TEAM_COLORS[code] ?? null;
}

export function branchLabel(country: string | null | undefined): string | null {
  if (country === 'JP') return 'JP';
  if (country === 'EN') return 'EN';
  return null;
}

/**
 * Format an MM-DD birthday as a localized date. Year is irrelevant — fans
 * care about month/day. Falls back to the raw string on parse failure.
 */
export function formatBirthday(mmdd: string | null | undefined, locale: Locale = 'ja'): string | null {
  if (!mmdd) return null;
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(mmdd);
  if (!m) return mmdd;
  const month = Number(m[1]);
  const day = Number(m[2]);
  return new Intl.DateTimeFormat(locale, {
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(2000, month - 1, day)));
}

/**
 * Format a debut date (YYYY-MM-DD) as a localized date.
 */
export function formatDebutDate(iso: string | null | undefined, locale: Locale = 'ja'): string | null {
  if (!iso) return null;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(iso);
  if (!m) return iso;
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))));
}
