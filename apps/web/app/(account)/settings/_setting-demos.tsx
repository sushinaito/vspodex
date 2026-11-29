'use client';

import type { CSSProperties, ReactNode } from 'react';
import { useI18n } from '@/components/i18n-provider';

/**
 * Small looping illustrations for settings whose effect is hard to picture
 * from a label alone. Pure CSS keyframes (`.ts-sdemo*` in globals.css) — no
 * timers, no media, nothing fetched.
 *
 * Each figure's static styles are its *final* frame, and the keyframes play
 * the sequence that leads there. Under `prefers-reduced-motion` the global
 * rule cuts every animation to one near-instant run, so viewers who reduce
 * motion see that final frame: the outcome the setting produces.
 *
 * Callers key a demo on the setting's value so every element restarts in
 * step when the value changes.
 */

function DemoCard({ caption, children }: { caption: string; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <figure className="ts-sdemo">
      <div className="ts-sdemo__stage" aria-hidden="true">
        {children}
      </div>
      <figcaption className="ts-sdemo__caption">
        <span className="ts-sdemo__label">{t('settings.demoLabel')}</span>
        <span>{caption}</span>
      </figcaption>
    </figure>
  );
}

function Pointer() {
  return (
    <span className="ts-sdemo__pointer">
      <span className="ts-sdemo__ripple" />
    </span>
  );
}

/**
 * A window's audio over the loop: steady on or off, or switching at the
 * moment the main window changes. Audible windows get the accent outline.
 */
type DemoAudio = 'on' | 'off' | 'gain' | 'lose';

const AUDIO_CLASSES: Record<DemoAudio, { on: string; off: string; glow: string }> = {
  on: { on: '', off: 'is-hidden', glow: '' },
  off: { on: 'is-hidden', off: '', glow: 'is-hidden' },
  gain: { on: 'is-appearing', off: 'is-vanishing', glow: 'is-fading-in' },
  lose: { on: 'is-vanishing', off: 'is-appearing', glow: 'is-vanishing' },
};

function Tile({
  className,
  hue,
  audio,
  children,
}: {
  className: string;
  hue: string;
  audio?: DemoAudio;
  children?: ReactNode;
}) {
  const classes = audio ? AUDIO_CLASSES[audio] : null;
  return (
    <span className={`ts-sdemo__tile ${className}`} style={{ '--sdemo-hue': hue } as CSSProperties}>
      <span className="ts-sdemo__face" />
      <span className="ts-sdemo__bar" />
      {classes && (
        <>
          <span className={`ts-sdemo__glow ${classes.glow}`} />
          <span className="ts-sdemo__snd">
            <span className={`ts-sdemo__snd-on ${classes.on}`}>
              <svg viewBox="0 0 24 24" width="9" height="9">
                <path d="M4 9v6h4l5 4V5L8 9H4zm12.5 3a4.5 4.5 0 0 0-2.4-4v8a4.5 4.5 0 0 0 2.4-4z" fill="currentColor" />
              </svg>
            </span>
            <span className={`ts-sdemo__snd-off ${classes.off}`}>
              <svg viewBox="0 0 24 24" width="9" height="9">
                <path d="M4 9v6h4l5 4V5L8 9H4zm12.5 1.5 1.8-1.8 1.4 1.4-1.8 1.8 1.8 1.8-1.4 1.4-1.8-1.8-1.8 1.8-1.4-1.4 1.8-1.8-1.8-1.8 1.4-1.4z" fill="currentColor" />
              </svg>
            </span>
          </span>
        </>
      )}
      {children}
    </span>
  );
}

const HUE_A = '#8b5cf6';
const HUE_B = '#06b6d4';
const HUE_C = '#f97316';

/**
 * Three windows; the viewer makes the top-right one the main window. With
 * audio following main, the speaker moves with it; without, it stays put.
 */
export function AudioFollowDemo({ follow }: { follow: boolean }) {
  const { t } = useI18n();
  return (
    <DemoCard caption={t(follow ? 'settings.demoAudioFollowOn' : 'settings.demoAudioFollowOff')}>
      <span className={`ts-sdemo__loop ts-sdemo-audio${follow ? ' ts-sdemo-audio--follow' : ''}`}>
        <span className="ts-sdemo__main-badge">{t('watch.multiViewHeroBadge')}</span>
        <Tile className="ts-sdemo-audio__a" hue={HUE_A} audio={follow ? 'lose' : 'on'} />
        <Tile className="ts-sdemo-audio__b" hue={HUE_B} audio={follow ? 'gain' : 'off'} />
        <Tile className="ts-sdemo-audio__c" hue={HUE_C} audio="off" />
        <Pointer />
      </span>
    </DemoCard>
  );
}

export type MultiViewEntryMode = 'ask' | 'auto' | 'off';

/** The watch page when a collaborator is live, for each entry mode. */
export function MultiViewEntryDemo({ mode }: { mode: MultiViewEntryMode }) {
  const { t } = useI18n();
  const caption =
    mode === 'auto'
      ? t('settings.demoEntryAuto')
      : mode === 'ask'
        ? t('settings.demoEntryAsk')
        : t('settings.demoEntryOff');
  return (
    <DemoCard caption={caption}>
      <span className={`ts-sdemo__loop ts-sdemo-entry ts-sdemo-entry--${mode}`}>
        <span className="ts-sdemo-entry__banner">
          <span className="ts-sdemo-entry__avatars">
            <span style={{ background: HUE_B }} />
            <span style={{ background: HUE_C }} />
          </span>
          <span className="ts-sdemo-entry__line" />
          <span className="ts-sdemo-entry__cta" />
        </span>
        <Tile className="ts-sdemo-entry__main" hue={HUE_A}>
          <span className="ts-sdemo-entry__toolbar">
            <svg viewBox="0 0 12 12" width="10" height="10" fill="currentColor">
              <rect x="1" y="1" width="4.5" height="10" rx="1" />
              <rect x="6.5" y="1" width="4.5" height="4.5" rx="1" />
              <rect x="6.5" y="6.5" width="4.5" height="4.5" rx="1" />
            </svg>
          </span>
        </Tile>
        <Tile className="ts-sdemo-entry__b" hue={HUE_B} />
        <Tile className="ts-sdemo-entry__c" hue={HUE_C} />
        {mode === 'ask' && <Pointer />}
      </span>
    </DemoCard>
  );
}

/**
 * Leaving the Music page while a track plays: the bottom player bar either
 * stays (and the music keeps going) or disappears until the viewer returns.
 */
export function PlayerBarDemo({ keepBar }: { keepBar: boolean }) {
  const { t } = useI18n();
  return (
    <DemoCard caption={t(keepBar ? 'settings.demoPlayerBarOn' : 'settings.demoPlayerBarOff')}>
      <span className={`ts-sdemo__loop ts-sdemo-music${keepBar ? ' ts-sdemo-music--keep' : ''}`}>
        <span className="ts-sdemo-music__rail">
          <span className="ts-sdemo-music__nav ts-sdemo-music__nav--other" />
          <span className="ts-sdemo-music__nav ts-sdemo-music__nav--music">
            <svg viewBox="0 0 24 24" width="8" height="8" fill="currentColor">
              <path d="M9 17.5a2.5 2.5 0 1 1-2-2.45V5l11-2v11.5a2.5 2.5 0 1 1-2-2.45V6.4l-7 1.27z" />
            </svg>
          </span>
          <span className="ts-sdemo-music__nav" />
        </span>
        {/* The Music page's track list, then another page's thumbnails. */}
        <span className="ts-sdemo-music__list">
          {[HUE_B, HUE_A, HUE_C].map((hue, i) => (
            <span key={hue} className={`ts-sdemo-music__row${i === 1 ? ' ts-sdemo-music__row--playing' : ''}`}>
              <span className="ts-sdemo-music__thumb" style={{ background: hue }} />
              <span className="ts-sdemo-music__text" />
            </span>
          ))}
        </span>
        <span className="ts-sdemo-music__grid">
          {[HUE_B, HUE_C, HUE_A, HUE_B].map((hue, i) => (
            <span key={i} className="ts-sdemo-music__card" style={{ '--sdemo-hue': hue } as CSSProperties} />
          ))}
        </span>
        <span className="ts-sdemo-music__bar">
          <span className="ts-sdemo-music__art" style={{ background: HUE_A }} />
          <span className="ts-sdemo-music__progress">
            <span />
          </span>
          <span className="ts-sdemo-music__eq">
            <i />
            <i />
            <i />
          </span>
        </span>
        <Pointer />
      </span>
    </DemoCard>
  );
}
