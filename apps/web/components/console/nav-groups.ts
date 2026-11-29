/**
 * The rail's navigation groups, shared by the desktop sidebar and the mobile
 * menu sheet.
 */
import type { ComponentProps } from 'react';
import type { TranslationKey } from '@/lib/i18n';
import type { Icon } from './icon';
import type { ConsoleNavKey } from './routes';

export interface NavItem {
  key: ConsoleNavKey;
  href: string;
  icon: ComponentProps<typeof Icon>['name'];
  labelKey: TranslationKey;
  /** A shorter label for the phone's bottom bar, where each button gets a sixth of the width. */
  barLabelKey?: TranslationKey;
  beta?: boolean;
}

export interface NavGroup {
  labelKey: TranslationKey;
  items: NavItem[];
}

/**
 * The permanent news & events page (/events), fed by the hourly Grok Bot routine. It sits in
 * Explore right under Clips (owner, 2026-10-09), not in a group of its own.
 */
const NEWS_ITEM: NavItem = { key: 'events', href: '/events', icon: 'news', labelKey: 'nav.news', barLabelKey: 'nav.barNews' };

export const NAV_GROUPS: NavGroup[] = [
  {
    labelKey: 'nav.explore',
    items: [
      { key: 'home', href: '/', icon: 'play', labelKey: 'nav.liveShort' },
      // Unified browse page (Live / Upcoming / Past tabs + the archive filter
      // bar). `clock`: the page's axis is time — what is on now, what is
      // scheduled, what has ended — and it is the one Explore glyph that
      // shares no shape with its neighbours. Not `mosaic`: that and `grid`
      // (All channels, four rows down) are both four-rectangle glyphs and
      // read as twins at 18px (see the note on `scissors` in icon.tsx).
      // `play` stays with Home so the two items are not twins either.
      { key: 'clips', href: '/clips', icon: 'scissors', labelKey: 'nav.clips' },
      NEWS_ITEM,
      { key: 'subtitles', href: '/subtitles', icon: 'captions', labelKey: 'nav.subtitles', beta: true },
      { key: 'music', href: '/music', icon: 'music', labelKey: 'nav.music' },
      { key: 'channels', href: '/channels', icon: 'grid', labelKey: 'nav.channelsAll', barLabelKey: 'nav.barChannels' },
      { key: 'category', href: '/category', icon: 'tag', labelKey: 'nav.categories' },
    ],
  },
  {
    labelKey: 'nav.personal',
    items: [
      { key: 'following', href: '/favorites', icon: 'starF', labelKey: 'nav.following' },
      { key: 'playlist', href: '/playlist', icon: 'list', labelKey: 'nav.playlist' },
      { key: 'notes', href: '/notes', icon: 'note', labelKey: 'nav.notes' },
      { key: 'history', href: '/history', icon: 'history', labelKey: 'nav.history' },
      { key: 'settings', href: '/settings', icon: 'sliders', labelKey: 'nav.settings' },
    ],
  },
];
