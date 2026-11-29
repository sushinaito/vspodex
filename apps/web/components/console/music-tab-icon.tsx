'use client';

import type { ComponentProps } from 'react';
import { Icon } from './icon';
import { useIsPlaying } from '../music/playback-bridge';

interface Props {
  iconName: ComponentProps<typeof Icon>['name'];
  iconSize: number;
}

/**
 * Wraps the music nav icon with an Arc-style overlay of floating ♪/♫ glyphs
 * that rise and fade while the player is actively playing. Subscribes via
 * `useIsPlaying` so the wrapper only re-renders on play/pause toggles, not on
 * every YT poll tick. Notes are decorative (`aria-hidden`) and won't render
 * during SSR — the bridge's server snapshot reports `isPlaying: false`.
 */
export function MusicTabIcon({ iconName, iconSize }: Props) {
  const isPlaying = useIsPlaying();
  return (
    <span className={`ts-music-tab-icon${isPlaying ? ' is-playing' : ''}`}>
      <Icon name={iconName} size={iconSize} />
      {isPlaying && (
        <span className="ts-music-tab-notes" aria-hidden>
          <span className="ts-music-tab-note">♪</span>
          <span className="ts-music-tab-note">♫</span>
          <span className="ts-music-tab-note">♪</span>
        </span>
      )}
    </span>
  );
}
