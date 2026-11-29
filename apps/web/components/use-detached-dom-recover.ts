'use client';

import { useEffect, useState } from 'react';
import { planDetachedDomRecover } from '@/lib/detached-dom';

/**
 * Error-boundary companion for the removeChild/insertBefore NotFoundError
 * family (see lib/detached-dom.ts). One remount via `reset()`; a second
 * hit inside the window falls through to the manual error UI so a
 * translator that keeps mutating the tree cannot loop.
 *
 * Recovery state is tied to the exact error object. A new/refused error
 * therefore exposes the manual UI immediately without a synchronous state
 * reset inside the effect.
 */
export function useDetachedDomRecover(error: unknown, reset: () => void): boolean {
  const [recoveringError, setRecoveringError] = useState<unknown>(null);

  useEffect(() => {
    let plan: ReturnType<typeof planDetachedDomRecover> = 'ignore';
    try {
      plan = planDetachedDomRecover(error, Date.now(), window.sessionStorage);
    } catch {
      return;
    }
    if (plan !== 'reset') return;

    console.warn('[detached-dom] a third party moved a React node; remounting once');
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setRecoveringError(error);
      reset();
    });
    return () => {
      cancelled = true;
    };
  }, [error, reset]);

  return Object.is(recoveringError, error);
}
