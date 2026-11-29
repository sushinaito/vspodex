'use client';

import { useId, useState, type CSSProperties, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { formatLocalTime, SSR_TIME_ZONE } from '@/components/local-time';
import { useI18n } from '@/components/i18n-provider';
import { useTheme, type ThemeMode } from '@/components/theme-provider';
import { useHydrated } from '@/components/use-hydrated';
import type { TranslationKey } from '@/lib/i18n';
import {
  readBranchPref,
  writeBranchPref,
  type BranchPref,
} from '@/lib/preferences/branch-pref';
import {
  readSidebarPlayerAutoPopup,
  writeSidebarPlayerAutoPopup,
} from '@/lib/music/sidebar-player-pref';
import {
  TIME_ZONE_OPTIONS,
  WATCH_DEFAULT_OPTIONS,
  writeUiPrefs,
  type TimeZonePref,
  type UiDensity,
  type UiPrefs,
  type WatchDefault,
} from '@/lib/preferences/ui-prefs';
import { useUiPrefs } from '@/lib/preferences/use-ui-prefs';
import {
  AudioFollowDemo,
  MultiViewEntryDemo,
  PlayerBarDemo,
  type MultiViewEntryMode,
} from './_setting-demos';

/*
 * The "This device" sections of the settings page. Everything here lives in
 * localStorage (or, for the branch, a cookie), applies the moment it changes,
 * and is never sent to the account.
 */

const DENSITY_LABEL_KEY: Record<UiDensity, TranslationKey> = {
  cozy: 'settings.densityCozy',
  compact: 'settings.densityCompact',
  comfortable: 'settings.densityComfortable',
};

const BRANCH_OPTIONS: { value: BranchPref; labelKey: TranslationKey; helpKey: TranslationKey }[] = [
  { value: null, labelKey: 'common.all', helpKey: 'settings.branchHelpAll' },
  { value: 'JP', labelKey: 'filter.branchJp', helpKey: 'settings.branchHelpJp' },
  { value: 'EN', labelKey: 'filter.branchEn', helpKey: 'settings.branchHelpEn' },
];

const TIME_ZONE_LABEL_KEY: Record<TimeZonePref, TranslationKey> = {
  local: 'settings.timeZoneLocal',
  jst: 'settings.timeZoneJst',
};

const WATCH_DEFAULT_LABEL_KEY: Record<WatchDefault, TranslationKey> = {
  last: 'settings.watchDefaultLast',
  on: 'settings.watchDefaultOn',
  off: 'settings.watchDefaultOff',
};

/** Controls stay disabled until hydration has read the stored values. */
function useDevicePrefs() {
  const prefs = useUiPrefs();
  const hydrated = useHydrated();
  const update = <K extends keyof UiPrefs>(key: K, value: UiPrefs[K]) => {
    writeUiPrefs({ [key]: value } as Partial<UiPrefs>);
  };
  return { prefs, hydrated, update };
}

/**
 * One on/off preference: title and hint on the left, the switch on the right,
 * and an optional illustration underneath.
 */
function SwitchRow({
  label,
  hint,
  checked,
  disabled,
  onLabel,
  offLabel,
  onChange,
  demo,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onLabel: string;
  offLabel: string;
  onChange: (next: boolean) => void;
  demo?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="ts-settings-row">
      <div className="ts-settings-row__text">
        <label className="ts-settings-row__title" htmlFor={id}>
          {label}
        </label>
        <p id={`${id}-hint`} className="ts-settings-row__hint">
          {hint}
        </p>
      </div>
      <label className="ts-settings-toggle ts-settings-row__control" htmlFor={id}>
        <span className="ts-settings-toggle__state" aria-hidden>
          {checked ? onLabel : offLabel}
        </span>
        <input
          id={id}
          type="checkbox"
          role="switch"
          className="ts-settings-toggle__input"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.currentTarget.checked)}
          aria-describedby={`${id}-hint`}
        />
        <span className="ts-settings-toggle__track" aria-hidden>
          <span className="ts-settings-toggle__thumb" />
        </span>
      </label>
      {demo && <div className="ts-settings-row__demo">{demo}</div>}
    </div>
  );
}

/** A preference with several values: text above, segmented control below. */
function ChoiceRow({
  label,
  hint,
  help,
  children,
}: {
  label: string;
  hint: string;
  help?: string;
  children: (labelId: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="ts-settings-row ts-settings-row--stacked">
      <div className="ts-settings-row__text">
        <h3 id={id} className="ts-settings-row__title">
          {label}
        </h3>
        <p className="ts-settings-row__hint">{hint}</p>
      </div>
      <div className="ts-settings-row__demo">
        {children(id)}
        {help && <p className="ts-settings-field__help">{help}</p>}
      </div>
    </div>
  );
}

function Segmented<T>({
  labelledBy,
  options,
  value,
  disabled,
  onSelect,
}: {
  labelledBy: string;
  options: { value: T; label: string; key: string }[];
  value: T;
  disabled: boolean;
  onSelect: (value: T) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-labelledby={labelledBy}
      className="ts-settings-segmented ts-settings-segmented--triple"
      style={{ '--seg-count': options.length } as CSSProperties}
    >
      {options.map((option) => (
        <button
          key={option.key}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          data-selected={value === option.value ? 'true' : undefined}
          disabled={disabled}
          className="ts-settings-segmented__option"
          onClick={() => onSelect(option.value)}
        >
          <span>{option.label}</span>
        </button>
      ))}
    </div>
  );
}

const DEVICE_THEME_OPTIONS: { value: ThemeMode; labelKey: TranslationKey }[] = [
  { value: 'dark', labelKey: 'theme.modeDark' },
  { value: 'light', labelKey: 'theme.modeLight' },
  { value: 'system', labelKey: 'theme.modeSystem' },
];

export function DisplaySettings({ showDeviceTheme = false }: { showDeviceTheme?: boolean } = {}) {
  const { t, locale } = useI18n();
  const router = useRouter();
  const { prefs, hydrated, update } = useDevicePrefs();
  const theme = useTheme();
  // Today's 21:00 in Japan, shown the way the chosen zone will show it.
  const [jstEvening] = useState(() => {
    const d = new Date();
    d.setUTCHours(12, 0, 0, 0);
    return d;
  });
  const exampleTime = formatLocalTime(jstEvening, 'time', locale,
    hydrated && prefs.timeZone === 'local' ? undefined : SSR_TIME_ZONE);
  const [chosenBranch, setBranch] = useState<BranchPref | undefined>(undefined);
  const branch = chosenBranch !== undefined ? chosenBranch : hydrated ? readBranchPref() : null;

  // Unlike the other prefs on this page, this one is read by middleware, not
  // by CSS or a client hook — it decides whether `/` is served from the CDN or
  // rendered per-request with a branch filter. Nothing already in the router
  // cache reflects the new value, so refresh after writing it.
  const updateBranch = (value: BranchPref) => {
    setBranch(value);
    writeBranchPref(value);
    router.refresh();
  };

  return (
    <div className="ts-settings-rows">
      {showDeviceTheme && (
        <ChoiceRow label={t('settings.themeTitle')} hint={t('settings.themeDescription')}>
          {(labelId) => (
            <Segmented
              labelledBy={labelId}
              value={theme.mode}
              disabled={!theme.hydrated}
              onSelect={(value) => theme.setMode(value)}
              options={DEVICE_THEME_OPTIONS.map((option) => ({
                value: option.value,
                key: option.value,
                label: t(option.labelKey),
              }))}
            />
          )}
        </ChoiceRow>
      )}
      <ChoiceRow label={t('settings.densityTitle')} hint={t('settings.densityDescription')}>
        {(labelId) => (
          <Segmented
            labelledBy={labelId}
            value={prefs.density}
            disabled={!hydrated}
            onSelect={(value) => update('density', value)}
            options={(Object.keys(DENSITY_LABEL_KEY) as UiDensity[]).map((value) => ({
              value,
              key: value,
              label: t(DENSITY_LABEL_KEY[value]),
            }))}
          />
        )}
      </ChoiceRow>

      <ChoiceRow
        label={t('settings.timeZoneTitle')}
        hint={t('settings.timeZoneDescription')}
        help={t('settings.timeZoneExample', { time: exampleTime })}
      >
        {(labelId) => (
          <Segmented
            labelledBy={labelId}
            value={prefs.timeZone}
            disabled={!hydrated}
            onSelect={(value) => update('timeZone', value)}
            options={TIME_ZONE_OPTIONS.map((value) => ({
              value,
              key: value,
              label: t(TIME_ZONE_LABEL_KEY[value]),
            }))}
          />
        )}
      </ChoiceRow>

      <SwitchRow
        label={t('settings.hideViewers')}
        hint={t('settings.hideViewersHint')}
        checked={prefs.hideViewerCounts}
        disabled={!hydrated}
        onLabel={t('settings.switchOn')}
        offLabel={t('settings.switchOff')}
        onChange={(next) => update('hideViewerCounts', next)}
      />

      {/* The JP/EN control that used to head the home feed. It stays
          device-local because different devices may be used for different
          viewing contexts. */}
      <ChoiceRow
        label={t('settings.branchTitle')}
        hint={t('settings.branchDescription')}
        help={t((BRANCH_OPTIONS.find((o) => o.value === branch) ?? BRANCH_OPTIONS[0]!).helpKey)}
      >
        {(labelId) => (
          <Segmented
            labelledBy={labelId}
            value={branch}
            disabled={!hydrated}
            onSelect={updateBranch}
            options={BRANCH_OPTIONS.map((option) => ({
              value: option.value,
              key: option.value ?? 'all',
              label: t(option.labelKey),
            }))}
          />
        )}
      </ChoiceRow>
    </div>
  );
}

/**
 * How each watch page starts. `last` is the behavior these controls always
 * had: the watch page remembers the viewer's last choice.
 */
export function WatchPageSettings() {
  const { t } = useI18n();
  const { prefs, hydrated, update } = useDevicePrefs();
  const rows: { key: 'watchTheater' | 'watchChatCollapsed' | 'watchSubtitles'; label: TranslationKey; hint: TranslationKey }[] = [
    { key: 'watchTheater', label: 'settings.watchTheater', hint: 'settings.watchTheaterHint' },
    { key: 'watchChatCollapsed', label: 'settings.watchChatCollapsed', hint: 'settings.watchChatCollapsedHint' },
    { key: 'watchSubtitles', label: 'settings.watchSubtitles', hint: 'settings.watchSubtitlesHint' },
  ];
  return (
    <div className="ts-settings-rows">
      {rows.map((row) => (
        <ChoiceRow key={row.key} label={t(row.label)} hint={t(row.hint)}>
          {(labelId) => (
            <Segmented
              labelledBy={labelId}
              value={prefs[row.key]}
              disabled={!hydrated}
              onSelect={(value) => update(row.key, value)}
              options={WATCH_DEFAULT_OPTIONS.map((value) => ({
                value,
                key: value,
                label: t(WATCH_DEFAULT_LABEL_KEY[value]),
              }))}
            />
          )}
        </ChoiceRow>
      ))}
    </div>
  );
}

export function MusicPlayerSettings() {
  const { t } = useI18n();
  const hydrated = useHydrated();
  const [chosen, setAutoPopup] = useState<boolean | null>(null);
  const autoPopup = chosen ?? (hydrated ? readSidebarPlayerAutoPopup() : true);

  return (
    <div className="ts-settings-rows">
      <SwitchRow
        label={t('settings.keepPlayerBar')}
        hint={t('settings.keepPlayerBarHint')}
        checked={autoPopup}
        disabled={!hydrated}
        onLabel={t('settings.keepPlayerBarOn')}
        offLabel={t('settings.keepPlayerBarOff')}
        onChange={(next) => {
          setAutoPopup(next);
          writeSidebarPlayerAutoPopup(next);
        }}
        demo={<PlayerBarDemo key={String(autoPopup)} keepBar={autoPopup} />}
      />
    </div>
  );
}

/** Mirrors `MultiViewSuggestBanner`: automatic entry wins over the banner. */
function entryMode(prefs: UiPrefs): MultiViewEntryMode {
  if (prefs.autoEnterMultiView) return 'auto';
  return prefs.showMultiViewSuggestion ? 'ask' : 'off';
}

export function MultiViewSettings() {
  const { t } = useI18n();
  const { prefs, hydrated, update } = useDevicePrefs();
  const mode = entryMode(prefs);

  return (
    <div className="ts-settings-rows">
      <SwitchRow
        label={t('settings.multiViewSuggestion')}
        hint={t('settings.multiViewSuggestionHint')}
        checked={prefs.showMultiViewSuggestion}
        disabled={!hydrated}
        onLabel={t('settings.multiViewSuggestionOn')}
        offLabel={t('settings.multiViewSuggestionOff')}
        onChange={(next) => update('showMultiViewSuggestion', next)}
      />
      <SwitchRow
        label={t('settings.multiViewAutoEnter')}
        hint={t('settings.multiViewAutoEnterHint')}
        checked={prefs.autoEnterMultiView}
        disabled={!hydrated}
        onLabel={t('settings.multiViewAutoEnterOn')}
        offLabel={t('settings.multiViewAutoEnterOff')}
        onChange={(next) => update('autoEnterMultiView', next)}
        demo={<MultiViewEntryDemo key={mode} mode={mode} />}
      />
      <SwitchRow
        label={t('settings.multiViewRestore')}
        hint={t('settings.multiViewRestoreHint')}
        checked={prefs.multiViewRestoreLayout}
        disabled={!hydrated}
        onLabel={t('settings.switchOn')}
        offLabel={t('settings.switchOff')}
        onChange={(next) => update('multiViewRestoreLayout', next)}
      />
      <SwitchRow
        label={t('settings.multiViewAudioFollow')}
        hint={t('settings.multiViewAudioFollowHint')}
        checked={prefs.multiViewAudioFollowsMain}
        disabled={!hydrated}
        onLabel={t('settings.multiViewAudioFollowOn')}
        offLabel={t('settings.multiViewAudioFollowOff')}
        onChange={(next) => update('multiViewAudioFollowsMain', next)}
        demo={
          <AudioFollowDemo
            key={String(prefs.multiViewAudioFollowsMain)}
            follow={prefs.multiViewAudioFollowsMain}
          />
        }
      />
    </div>
  );
}
