'use server';

import { revalidatePath } from 'next/cache';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { getAccountSettingsStore } from '@/lib/auth/account-settings-store';
import { getSession } from '@/lib/auth/session';
import {
  LOCALE_COOKIE,
  LOCALE_COOKIE_MAX_AGE,
  parseLocale,
  type Locale,
  type TranslationKey,
} from '@/lib/i18n';
import { ACCENT_HEX } from '@/lib/accent-on';
import { isAllowedAvatarChange } from '@/lib/avatar-policy';


const ProfileSchema = z.object({
  displayName: z.string().min(1).max(48),
  statusMessage: z
    .string()
    .max(140)
    .optional()
    .nullable()
    .transform((v) => (v && v.trim().length > 0 ? v : null)),
  bio: z
    .string()
    .max(500)
    .optional()
    .nullable()
    .transform((v) => (v && v.trim().length > 0 ? v : null)),
  avatarUrl: z
    .string()
    .max(2048)
    .optional()
    .nullable()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : null)),
});

const AppearanceSchema = z.object({
  themePreference: z.enum(['dark', 'light']),
  accentColor: z
    .string()
    .nullable()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : null))
    .refine((v) => v == null || ACCENT_HEX.test(v), { message: 'Accent must be #rrggbb' }),
});

const OshiSchema = z.object({
  oshiChannelId: z
    .string()
    .nullable()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : null))
    .refine((v) => v == null || /^[0-9a-f-]{36}$/i.test(v), { message: 'Invalid channel id' }),
});

export type UpdateProfileResult = { ok: true } | { ok: false; errorKey: TranslationKey };
export type UpdateLanguageResult = { ok: true; locale: Locale } | { ok: false; errorKey: TranslationKey };
type UpdateThemeResult = { ok: true; theme: 'dark' | 'light' } | { ok: false };
export type UpdateAppearanceResult =
  | { ok: true; theme: 'dark' | 'light'; accent: string | null }
  | { ok: false; errorKey: TranslationKey };
export type UpdateOshiResult =
  | { ok: true; oshiChannelId: string | null }
  | { ok: false; errorKey: TranslationKey };

const THEME_COOKIE = 'theme';
const ACCENT_COOKIE = 'ts-accent';
const THEME_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

export async function updateProfileAction(_prev: unknown, formData: FormData): Promise<UpdateProfileResult> {
  const session = await getSession();
  if (!session?.profile) return { ok: false, errorKey: 'profile.error.notSignedIn' };

  const parsed = ProfileSchema.safeParse({
    displayName: formData.get('displayName'),
    statusMessage: formData.get('statusMessage') || null,
    bio: formData.get('bio') || null,
    avatarUrl: formData.get('avatarUrl') || null,
  });
  if (!parsed.success) return { ok: false, errorKey: 'profile.error.invalidInput' };

  if (!isAllowedAvatarChange(parsed.data.avatarUrl, session.profile.avatarUrl)) {
    return { ok: false, errorKey: 'profile.error.avatarHost' };
  }

  await getAccountSettingsStore().updateProfile(session.profile.id, {
    displayName: parsed.data.displayName,
    statusMessage: parsed.data.statusMessage,
    bio: parsed.data.bio,
    avatarUrl: parsed.data.avatarUrl,
    updatedAt: new Date(),
  });

  revalidatePath('/settings');
  revalidatePath('/profile');
  return { ok: true };
}

export async function updateLanguageAction(_prev: unknown, formData: FormData): Promise<UpdateLanguageResult> {
  const locale = parseLocale(formData.get('locale'));
  if (!locale) return { ok: false, errorKey: 'settings.languageErrorInvalid' };

  const cookieStore = await cookies();
  cookieStore.set(LOCALE_COOKIE, locale, {
    path: '/',
    maxAge: LOCALE_COOKIE_MAX_AGE,
    sameSite: 'lax',
  });

  const session = await getSession();
  if (session?.profile) {
    await getAccountSettingsStore().updateProfile(session.profile.id, {
      uiLanguage: locale,
      updatedAt: new Date(),
    });
  }

  revalidatePublicPath('/');
  revalidatePath('/settings');
  revalidatePath('/profile');
  return { ok: true, locale };
}

/**
 * Save a signed-in viewer's account language from the header language pills.
 *
 * The pills already set the `ts-locale` cookie in the browser, which is what
 * every page renders from; this only stores `uiLanguage`, so a fresh browser
 * with no cookie yet opens in the same language. Unlike `updateLanguageAction`
 * it deliberately sets no cookie (Next would re-render the page a second time)
 * and revalidates nothing (that would invalidate shared home caches on every
 * click). Signed-out requests and unknown locales write nothing.
 */
export async function saveAccountLanguageAction(raw: string): Promise<{ ok: boolean }> {
  const locale = parseLocale(raw);
  if (!locale) return { ok: false };
  const session = await getSession();
  if (!session?.profile) return { ok: false };
  await getAccountSettingsStore().updateProfile(session.profile.id, {
    uiLanguage: locale,
    updatedAt: new Date(),
  });
  return { ok: true };
}

export async function updateThemeAction(theme: 'dark' | 'light'): Promise<UpdateThemeResult> {
  if (theme !== 'dark' && theme !== 'light') return { ok: false };

  const cookieStore = await cookies();
  cookieStore.set(THEME_COOKIE, theme, {
    path: '/',
    maxAge: THEME_COOKIE_MAX_AGE,
    sameSite: 'lax',
  });

  const session = await getSession();
  if (session?.profile) {
    await getAccountSettingsStore().updateProfile(session.profile.id, {
      themePreference: theme,
      updatedAt: new Date(),
    });
  }

  return { ok: true, theme };
}

export async function updateAppearanceAction(
  _prev: unknown,
  formData: FormData,
): Promise<UpdateAppearanceResult> {
  const parsed = AppearanceSchema.safeParse({
    themePreference: formData.get('themePreference'),
    accentColor: formData.get('accentColor'),
  });
  if (!parsed.success) return { ok: false, errorKey: 'profile.error.invalidInput' };

  const { themePreference, accentColor } = parsed.data;
  const cookieStore = await cookies();
  cookieStore.set(THEME_COOKIE, themePreference, {
    path: '/',
    maxAge: THEME_COOKIE_MAX_AGE,
    sameSite: 'lax',
  });
  if (accentColor) {
    cookieStore.set(ACCENT_COOKIE, accentColor, {
      path: '/',
      maxAge: THEME_COOKIE_MAX_AGE,
      sameSite: 'lax',
    });
  } else {
    cookieStore.delete(ACCENT_COOKIE);
  }

  const session = await getSession();
  if (session?.profile) {
    await getAccountSettingsStore().updateProfile(session.profile.id, {
      themePreference,
      accentColor,
      updatedAt: new Date(),
    });
  }

  revalidatePublicPath('/');
  revalidatePath('/settings');
  revalidatePath('/profile');
  return { ok: true, theme: themePreference, accent: accentColor };
}

export async function updateOshiAction(
  _prev: unknown,
  formData: FormData,
): Promise<UpdateOshiResult> {
  const session = await getSession();
  if (!session?.profile) return { ok: false, errorKey: 'profile.error.notSignedIn' };

  const parsed = OshiSchema.safeParse({ oshiChannelId: formData.get('oshiChannelId') });
  if (!parsed.success) return { ok: false, errorKey: 'profile.error.invalidInput' };

  await getAccountSettingsStore().updateProfile(session.profile.id, {
    oshiChannelId: parsed.data.oshiChannelId,
    updatedAt: new Date(),
  });

  revalidatePath('/settings');
  revalidatePath('/profile');
  return { ok: true, oshiChannelId: parsed.data.oshiChannelId ?? null };
}
