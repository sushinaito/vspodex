'use client';

import Link from 'next/link';
import { useSyncExternalStore, type ReactNode } from 'react';
import { readBranchPref } from '@/lib/preferences/branch-pref';
import { clearBranchHref } from '@/lib/streams/game-filters';

const subscribeNever = () => () => {};

/**
 * Where a branch "clear" goes for this viewer. The saved `ts-branch`
 * preference is read in the browser, never on the server: the home feed's
 * HTML must stay session-free (see `cdn-temp-uncache-headers.test.ts`). The
 * server snapshot is "no preference", so the link starts on the static `/`
 * and switches to `/?branch=all` after hydration only when one is saved.
 */
export function useClearBranchHref(game: string | null): string {
  const hasSavedBranch = useSyncExternalStore(
    subscribeNever,
    () => readBranchPref() !== null,
    () => false,
  );
  return clearBranchHref(game, hasSavedBranch);
}

export function ClearBranchLink({
  game,
  className,
  children,
}: {
  game: string | null;
  className?: string;
  children: ReactNode;
}) {
  const href = useClearBranchHref(game);
  return (
    <Link href={href} prefetch={false} className={className}>
      {children}
    </Link>
  );
}
