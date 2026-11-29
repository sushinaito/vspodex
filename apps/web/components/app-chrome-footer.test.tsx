import { isValidElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

// Failure mode documented before implementation:
// /feed.xml was linked only via <link rel="alternate"> in <head> with zero visible UI link.
// The footer link must NOT prefetch (non-HTML XML Route Handler).

vi.mock('next/image', () => ({ default: 'img' }));
vi.mock('@/components/entry-language-links', () => ({ EntryLanguageLinks: 'EntryLanguageLinks' }));
vi.mock('@/components/header', () => ({ Header: 'Header' }));
vi.mock('@/components/command-palette-trigger', () => ({ CommandPaletteTrigger: 'CommandPaletteTrigger' }));
vi.mock('@/components/keyboard-shortcuts-trigger', () => ({ KeyboardShortcutsTrigger: 'KeyboardShortcutsTrigger' }));
vi.mock('@/components/i18n-provider', () => ({ I18nProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/components/stream-status-refresh', () => ({ StreamStatusRefresh: 'StreamStatusRefresh' }));
vi.mock('@/components/console/queue-provider', () => ({ PlaylistProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/components/console/queue-dock', () => ({ PlaylistDock: 'PlaylistDock' }));
vi.mock('@/components/console/mobile-nav', () => ({ ConsoleMobileNav: 'ConsoleMobileNav' }));
vi.mock('@/components/console/sidebar', () => ({ ConsoleSidebar: 'ConsoleSidebar' }));
vi.mock('@/components/ui-prefs-applier', () => ({ UiPrefsApplier: 'UiPrefsApplier' }));
vi.mock('@/components/auth/favorites-provider', () => ({ FavoritesProvider: ({ children }: { children: ReactNode }) => children }));

import { AppChrome } from './app-chrome';

function collectLinks(node: ReactNode, out: Array<{ type: unknown; props: Record<string, unknown> }> = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectLinks(child, out);
  } else if (isValidElement<Record<string, unknown>>(node)) {
    if (typeof node.props.href === 'string') {
      out.push({ type: node.type, props: node.props });
    }
    collectLinks(node.props.children as ReactNode, out);
  }
  return out;
}

describe('AppChrome footer discovery links', () => {
  it('renders a subtle non-prefetching RSS link to /feed.xml in the footer', () => {
    const tree = AppChrome({ locale: 'en', children: null });
    const links = collectLinks(tree);
    const rss = links.find((l) => l.props.href === '/feed.xml');
    expect(rss).toBeDefined();
    // Plain <a> (not next/link) avoids prefetching and avoids an rsc:1 request to application/rss+xml.
    expect(rss?.type).toBe('a');
    expect(rss?.props.children).toBe('RSS');
  });
});
