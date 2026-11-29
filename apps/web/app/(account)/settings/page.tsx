import type { Metadata } from 'next';
import Link from 'next/link';
import { getDb, channel, asc, visibleChannel } from '@tsukimi/db';
import { Icon } from '@/components/console/icon';
import { ConsolePageShell } from '@/components/console/page-shell';
import { getSession } from '@/lib/auth/session';
import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1RosterOptionsStore} from '@/lib/channels/d1-options-store';
import { getRequestLocale, tFor } from '@/lib/i18n-server';
import { translate } from '@/lib/i18n';
import { ProfileEditor } from './_editor';
import { LanguageSettings } from './_language-settings';
import { DisplaySettings, MultiViewSettings, MusicPlayerSettings, WatchPageSettings } from './_device-settings';
import { AppearanceSettings } from './_appearance-settings';
import { OshiSettings, type OshiChannelOption } from './_oshi-settings';
import { FeedbackForm } from '@/components/feedback-form';
import { SettingsNav } from './_nav';

type TFunction = (
  key: Parameters<typeof translate>[1],
  values?: Parameters<typeof translate>[2],
) => string;

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  return {
    title: translate(locale, 'profile.title'),
    description: translate(locale, 'profile.subExtended'),
  };
}

export default async function SettingsPage() {
  const session = await getSession();
  const locale = await getRequestLocale(session);
  const t = tFor(locale);

  if (!session?.profile) {
    return (
      <ConsolePageShell
        active="settings"
        crumb={[{ label: t('nav.personal') }, { label: t('nav.settings') }]}
        title={t('profile.title')}
        sub={t('settings.languageOnlySub')}
        breadcrumbAriaLabel={t('breadcrumb.aria')}
      >
        <SignedOutBanner t={t} />
        <div className="ts-settings-shell ts-settings-shell--signed-out">
          <SettingsNav
            sections={[
              ...deviceNavSections(t),
              { id: 'language', label: t('settings.navLanguage'), eyebrow: t('settings.eyebrowSystem') },
              { id: 'legal', label: t('settings.navLegal'), eyebrow: t('settings.eyebrowSystem') },
            ]}
          />
          <div className="ts-settings-content">
            <DeviceSections t={t} showDeviceTheme />
            <Section id="language" eyebrow={t('settings.eyebrowSystem')} title={t('settings.languageTitle')} description={t('settings.languageDescription')} scope="device" t={t}>
              <LanguageSettings initialLocale={locale} />
            </Section>
            <LegalSection t={t} />
          </div>
        </div>
      </ConsolePageShell>
    );
  }

  const profile = session.profile;

  // Channel list for the oshi picker. Match the welcome flow's filter so the
  // settings page sees the same approved roster.
  const native = getNativeWebStore(createD1RosterOptionsStore);
  const channelRows = native ? await native.settingsOptions() : await getDb()
    .select({
      id: channel.id,
      slug: channel.slug,
      displayName: channel.displayName,
      avatarUrl: channel.avatarUrl,
      accentColor: channel.accentColor,
    })
    .from(channel)
    .where(visibleChannel)
    .orderBy(asc(channel.displayName))
    .limit(400);

  const channels: OshiChannelOption[] = channelRows.map((c) => ({
    id: c.id,
    slug: c.slug,
    displayName: c.displayName,
    avatarUrl: c.avatarUrl,
    accentColor: c.accentColor,
  }));

  const oshiChannel = profile.oshiChannelId
    ? channels.find((c) => c.id === profile.oshiChannelId) ?? null
    : null;

  return (
    <ConsolePageShell
      active="settings"
      crumb={[{ label: t('nav.personal') }, { label: t('nav.settings') }]}
      title={t('profile.title')}
      sub={t('profile.subExtended')}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      <div className="ts-settings-shell">
        <SettingsNav
          sections={[
            { id: 'profile', label: t('settings.navProfile'), eyebrow: t('settings.eyebrowPersonal') },
            { id: 'appearance', label: t('settings.navAppearance'), eyebrow: t('settings.eyebrowPersonal') },
            { id: 'oshi', label: t('settings.oshiTitle'), eyebrow: t('settings.eyebrowPersonal') },
            ...deviceNavSections(t),
            { id: 'language', label: t('settings.navLanguage'), eyebrow: t('settings.eyebrowSystem') },
            { id: 'feedback', label: t('settings.navFeedback'), eyebrow: t('settings.eyebrowSystem') },
            { id: 'legal', label: t('settings.navLegal'), eyebrow: t('settings.eyebrowSystem') },
          ]}
        />

        <div className="ts-settings-content">
          <Section
            id="profile"
            eyebrow={t('settings.eyebrowPersonal')}
            title={t('profile.profileTitle')}
            description={t('profile.profileDescription')}
            scope="account"
            t={t}
          >
            <ProfileEditor
              initial={{
                username: profile.username,
                displayName: profile.displayName,
                avatarUrl: profile.avatarUrl,
                statusMessage: profile.statusMessage,
                bio: profile.bio,
              }}
            />
          </Section>

          <Section
            id="appearance"
            eyebrow={t('settings.eyebrowPersonal')}
            title={t('profile.appearanceTitle')}
            description={t('settings.appearanceDescriptionFull')}
            scope="account"
            t={t}
          >
            <AppearanceSettings
              initial={{
                themePreference: profile.themePreference,
                accentColor: profile.accentColor,
                oshiAccentColor: oshiChannel?.accentColor ?? null,
                oshiName: oshiChannel?.displayName ?? null,
              }}
            />
          </Section>

          <Section
            id="oshi"
            eyebrow={t('settings.eyebrowPersonal')}
            title={t('settings.oshiTitle')}
            description={t('settings.oshiDescription')}
            scope="account"
            t={t}
          >
            <OshiSettings
              channels={channels}
              initial={{ oshiChannelId: profile.oshiChannelId }}
            />
          </Section>

          <DeviceSections t={t} />

          <Section
            id="language"
            eyebrow={t('settings.eyebrowSystem')}
            title={t('settings.languageTitle')}
            description={t('settings.languageDescription')}
            scope="account"
            t={t}
          >
            <LanguageSettings initialLocale={locale} />
          </Section>

          <Section
            id="feedback"
            eyebrow={t('settings.eyebrowSystem')}
            title={t('settings.feedbackTitle')}
            description={t('settings.feedbackDescription')}
            t={t}
          >
            <FeedbackForm />
          </Section>

          <LegalSection t={t} />
        </div>
      </div>
    </ConsolePageShell>
  );
}

/**
 * The per-device preferences, shared by the signed-in and signed-out pages.
 * Grouped under one eyebrow so the nav reads Personal → This device → System.
 */
function deviceNavSections(t: TFunction) {
  const eyebrow = t('settings.eyebrowDevice');
  return [
    { id: 'display', label: t('settings.displayTitle'), eyebrow },
    { id: 'watch', label: t('settings.watchTitle'), eyebrow },
    { id: 'music', label: t('settings.playerTitle'), eyebrow },
    { id: 'multiview', label: t('settings.multiViewTitle'), eyebrow },
  ];
}

function DeviceSections({ t, showDeviceTheme = false }: { t: TFunction; showDeviceTheme?: boolean }) {
  const eyebrow = t('settings.eyebrowDevice');
  return (
    <>
      <Section
        id="display"
        eyebrow={eyebrow}
        title={t('settings.displayTitle')}
        description={t('settings.displayDescription')}
        scope="device"
        t={t}
      >
        <DisplaySettings showDeviceTheme={showDeviceTheme} />
      </Section>
      <Section
        id="watch"
        eyebrow={eyebrow}
        title={t('settings.watchTitle')}
        description={t('settings.watchDescription')}
        scope="device"
        t={t}
      >
        <WatchPageSettings />
      </Section>
      <Section
        id="music"
        eyebrow={eyebrow}
        title={t('settings.playerTitle')}
        description={t('settings.playerDescription')}
        scope="device"
        t={t}
      >
        <MusicPlayerSettings />
      </Section>
      <Section
        id="multiview"
        eyebrow={eyebrow}
        title={t('settings.multiViewTitle')}
        description={t('settings.multiViewDescription')}
        scope="device"
        t={t}
      >
        <MultiViewSettings />
      </Section>
    </>
  );
}

function Section({
  id,
  eyebrow,
  title,
  description,
  scope,
  t,
  children,
}: {
  id: string;
  eyebrow?: string;
  title: string;
  description?: string;
  /** Where the section's choices are stored, shown as a chip in the header. */
  scope?: 'account' | 'device';
  t: TFunction;
  children: React.ReactNode;
}) {
  return (
    <section
      id={`settings-${id}`}
      className="ts-settings-section"
      aria-labelledby={`settings-${id}-title`}
    >
      <header className="ts-settings-section__head">
        <div className="ts-settings-section__headrow">
          <div>
            {eyebrow && <p className="ts-settings-section__eyebrow">{eyebrow}</p>}
            <h2 id={`settings-${id}-title`} className="ts-settings-section__title">
              {title}
            </h2>
          </div>
          {scope && (
            <span className="ts-settings-scope" data-scope={scope}>
              <ScopeIcon scope={scope} />
              {t(scope === 'account' ? 'settings.scopeAccount' : 'settings.scopeDevice')}
            </span>
          )}
        </div>
        {description && <p className="ts-settings-section__desc">{description}</p>}
      </header>
      <div className="ts-settings-section__body">{children}</div>
    </section>
  );
}

function ScopeIcon({ scope }: { scope: 'account' | 'device' }) {
  return scope === 'account' ? (
    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M17.5 19a4.5 4.5 0 1 0-1.4-8.8A6 6 0 0 0 4.5 12 3.5 3.5 0 0 0 6 19z" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </svg>
  );
}

function LegalSection({ t }: { t: TFunction }) {
  return (
    <Section
      id="legal"
      eyebrow={t('settings.eyebrowSystem')}
      title={t('settings.legalTitle')}
      description={t('settings.legalDescription')}
      t={t}
    >
      <div className="ts-settings-legal" aria-label={t('settings.legalTitle')}>
        <Link href="/terms" className="ts-settings-legal__link">
          <span>{t('app.footerTerms')}</span>
          <Icon name="link" size={14} />
        </Link>
        <Link href="/privacy" className="ts-settings-legal__link">
          <span>{t('app.footerPrivacy')}</span>
          <Icon name="link" size={14} />
        </Link>
        <a
          href="https://www.youtube.com/t/terms"
          className="ts-settings-legal__link"
          rel="noopener noreferrer"
        >
          <span>{t('app.footerYoutubeTerms')}</span>
          <Icon name="link" size={14} />
        </a>
      </div>
    </Section>
  );
}

function SignedOutBanner({ t }: { t: TFunction }) {
  return (
    <aside
      className="ts-settings-signed-out-banner"
      role="status"
      aria-labelledby="settings-signed-out-title"
    >
      <div className="ts-settings-signed-out-banner__body">
        <h2 id="settings-signed-out-title" className="ts-settings-signed-out-banner__title">
          {t('settings.signedOutBannerTitle')}
        </h2>
        <p className="ts-settings-signed-out-banner__sub">
          {t('settings.signedOutBannerBody')}
        </p>
      </div>
      <Link href="/login?next=/settings" className="ts-button-primary">
        <Icon name="sliders" size={14} />
        {t('settings.lockedAction')}
      </Link>
    </aside>
  );
}
