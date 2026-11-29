'use client';

import { Children, useEffect, useRef, useState, type ReactNode } from 'react';
import { CollectionPager } from '@/components/collection';
import { useI18n } from '@/components/i18n-provider';
import { hrefWithHash, readHashParams } from '@/lib/use-url-hash-state';

/** Posts per page of "Latest". The feed itself is capped at FEED_LIMIT rows. */
export const POSTS_PAGE_SIZE = 16;

function pageForItemHash(hash: string, itemIds?: readonly string[]): number | null {
  if (!itemIds || itemIds.length === 0) return null;
  if (!hash.startsWith('#item-')) return null;
  const id = hash.slice('#item-'.length);
  const idx = itemIds.indexOf(id);
  return idx >= 0 ? Math.floor(idx / POSTS_PAGE_SIZE) + 1 : null;
}

/**
 * Pages the server-rendered "Latest" tiles on the client. Every row is already
 * in the cached HTML, so paging reads nothing new; the page lives in the URL
 * fragment so a `?page=` twin never misses the cache, while preserving
 * `#item-<id>` post deep links across pages.
 */
export function PagedPosts({
  children,
  label,
  itemIds,
}: {
  children: ReactNode;
  label: string;
  itemIds?: readonly string[];
}) {
  const { t, locale } = useI18n();
  const rows = Children.toArray(children);
  const lastPage = Math.max(1, Math.ceil(rows.length / POSTS_PAGE_SIZE));
  const [page, setPage] = useState(1);
  const userPagedRef = useRef(false);
  const list = useRef<HTMLOListElement>(null);

  useEffect(() => {
    const applyHash = () => {
      const hash = window.location.hash;
      const itemPage = pageForItemHash(hash, itemIds);
      if (itemPage !== null) {
        setPage(itemPage);
        return;
      }
      const restored = Number(readHashParams(hash).get('page'));
      if (Number.isInteger(restored) && restored > 1) {
        setPage(restored);
      }
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    return () => window.removeEventListener('hashchange', applyHash);
  }, [itemIds]);

  const current = Math.min(page, lastPage);
  const changePage = (n: number) => {
    userPagedRef.current = true;
    setPage(n);
    const nextHash = n > 1 ? `page=${n}` : '';
    const nextUrl = hrefWithHash(window.location.href, nextHash);
    if (nextUrl !== window.location.href) {
      window.history.replaceState(window.history.state, '', nextUrl);
    }
    list.current?.scrollIntoView({ block: 'start' });
  };
  const start = (current - 1) * POSTS_PAGE_SIZE;
  return (
    <>
      <ol ref={list} className="ts-md-posts__list">{rows.slice(start, start + POSTS_PAGE_SIZE)}</ol>
      {lastPage > 1 ? (
        <CollectionPager
          mode="pages"
          ariaLabel={label}
          page={current}
          lastPage={lastPage}
          onPageChange={changePage}
          total={rows.length}
          pageSize={POSTS_PAGE_SIZE}
          locale={locale}
          prevLabel={t('pager.prev')}
          nextLabel={t('pager.next')}
          jumpLabel={t('pager.jump')}
          jumpAria={t('pager.jumpAria')}
          jumpGo={t('pager.jumpGo')}
          gapLabel={t('pager.gap')}
          pageAria={(n) => t('pager.pageAria', { page: n })}
          rangeLabel={(from, to, total) => t('pager.range', { from, to, total })}
        />
      ) : null}
    </>
  );
}
