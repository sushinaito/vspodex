'use client';

import { useEffect, useState } from 'react';
import { SlotLabel } from './slot-label';

interface Props {
  /** Raw value. Only used to pick the roll direction. */
  value: number;
  /** Display text for `value` — already abbreviated/localized by the caller. */
  label: string;
  className?: string;
  title?: string;
}

const MAX_UPDATE_DELAY_MS = 3000;

/**
 * A number whose glyphs roll when it changes: up when it grows, down when it
 * shrinks. Spread feed updates across a short random window so all cards
 * don't roll together. Initial values render immediately, including on SSR.
 *
 * Feed numbers arrive from `AutoRefresh`'s periodic `router.refresh()`, which
 * re-renders the tree with fresh props and no memory of what was on screen a
 * moment ago — so the direction has to be derived here, from the previous
 * value.
 *
 * That previous value is held in state and adjusted during render (React's
 * "adjusting state when a prop changes" pattern) rather than in a ref. The
 * refresh runs inside `startTransition`, so React is free to render this
 * component speculatively and throw the result away; a ref mutated during
 * render would let a discarded pass move the baseline and make the *next* real
 * change roll the wrong way. State that changes during render is re-run and
 * discarded together with the render that set it, so the baseline only ever
 * advances for renders that commit.
 */
export function SlotNumber({ value, label, className, title }: Props) {
  const [displayed, setDisplayed] = useState({ value, label });
  const [prev, setPrev] = useState(value);
  const [direction, setDirection] = useState<'up' | 'down'>('up');

  useEffect(() => {
    // An abbreviated count can stay unchanged even when its raw value moves.
    if (label === displayed.label) return;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const timer = window.setTimeout(
      () => setDisplayed({ value, label }),
      reducedMotion ? 0 : Math.random() * MAX_UPDATE_DELAY_MS,
    );
    // A newer snapshot replaces any pending value; unmounts cancel it too.
    return () => window.clearTimeout(timer);
  }, [value, label, displayed.label]);

  if (displayed.value !== prev) {
    // React re-runs this component immediately with the updated state, before
    // committing anything or running effects — so {@link SlotLabel} animates
    // with the direction computed here, not the previous one.
    setPrev(displayed.value);
    setDirection(displayed.value < prev ? 'down' : 'up');
  }

  return (
    <SlotLabel text={displayed.label} options={{ direction }} className={className} title={title} />
  );
}
