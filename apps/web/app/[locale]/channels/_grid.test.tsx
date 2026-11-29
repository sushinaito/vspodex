// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';
import type { Locale } from '@/lib/i18n';

// Failure modes documented before implementation:
// 1. (review of #1674) Prefixing directory tiles with the page locale put every
//    human visitor of /channels (rewritten onto their cookie locale) on
//    /<locale>/channel/<slug>. Those URLs persist their language in the
//    browser (EntryLanguageLinks), so a shared member link switched the
//    recipient's site language. Localized profiles are discovered through
//    hreflang only (owner, 2026-10-11; validation/localized-channel-urls.md).
// 2. Channel directory tiles must keep prefetch={false} to avoid prefetch storms.

const linkPropsLog = vi.hoisted(() => [] as Array<{ href: string; prefetch?: boolean }>);
vi.mock('@/components/hoverable-link', () => ({
  HoverableLink: ({
    href,
    prefetch,
    children,
    ...rest
  }: {
    href: string;
    prefetch?: boolean;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => {
    linkPropsLog.push({ href, prefetch });
    return (
      <a href={href} data-prefetch={String(prefetch)} {...rest}>
        {children}
      </a>
    );
  },
}));

import { ChannelDirectoryGrid } from './_grid';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SAMPLE_ROWS = [
  {
    id: 'ch-1',
    slug: 'hanabusa-lisa',
    displayName: '英リサ',
    avatarUrl: null,
    accentColor: '#d1de79',
    country: 'JP',
    debutDate: '2020-08-15',
    isLive: true,
  },
  {
    id: 'ch-2',
    slug: 'kaga-sumire',
    displayName: '花芽すみれ',
    avatarUrl: null,
    accentColor: '#b59ae8',
    country: 'JP',
    debutDate: '2018-10-20',
    isLive: false,
  },
];

describe('ChannelDirectoryGrid channel links', () => {
  it.each(['zh-Hant', 'ja', 'en', 'zh-Hans'] as const)(
    'links /%s/channels tiles to the unprefixed /channel/<slug> with prefetch={false}',
    async (locale: Locale) => {
      linkPropsLog.length = 0;
      const host = document.createElement('div');
      const root = createRoot(host);
      await act(async () => {
        root.render(
          <I18nProvider locale={locale}>
            <ChannelDirectoryGrid rows={SAMPLE_ROWS} />
          </I18nProvider>,
        );
      });
      const hrefs = [...host.querySelectorAll('a')].map((a) => a.getAttribute('href'));
      expect(hrefs).toEqual(['/channel/kaga-sumire', '/channel/hanabusa-lisa']);
      expect(linkPropsLog).toEqual([
        { href: '/channel/kaga-sumire', prefetch: false },
        { href: '/channel/hanabusa-lisa', prefetch: false },
      ]);
      await act(async () => root.unmount());
    },
  );
});
