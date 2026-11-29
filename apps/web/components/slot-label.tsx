'use client';

import { useEffect, useRef } from 'react';
import { animateSlotText, buildSlotText, clearSlotText, type SlotOptions } from 'slot-text';

interface Props {
  /** Current text. Changing it rolls the glyphs from the previous value. */
  text: string;
  /** Roll options (direction, stagger, bounce, …). Read fresh on each change. */
  options?: SlotOptions;
  className?: string;
  title?: string;
}

/**
 * SSR-friendly React wrapper over slot-text's imperative API.
 *
 * The package's stock `<SlotText>` renders an empty span and only fills it from
 * a `useEffect`, so a label flashes blank (and the pill reflows) until hydration
 * runs. That's fine for a click-triggered "Copy → Copied" button but ugly for
 * an above-the-fold status/viewer pill that's present on first paint.
 *
 * Instead we render the initial text as real SSR markup, then on mount hand the
 * element to slot-text, which restructures it into per-glyph cells *in place* —
 * same glyphs, no visible change, no layout shift. After that, `text` changes
 * are animated imperatively through the ref; React's view of the children stays
 * pinned to the initial value, so it never reconciles (and never clobbers) the
 * DOM the library now owns. Attribute-only updates (e.g. the pill's colour class
 * flipping live → ended) still flow through React normally.
 */
export function SlotLabel({ text, options, className, title }: Props) {
  const ref = useRef<HTMLSpanElement>(null);
  // Pin the first value: it's what the server rendered and what React keeps as
  // this span's children for the rest of its life.
  const initialRef = useRef(text);
  const optionsRef = useRef(options);
  const readyRef = useRef(false);
  const firstRef = useRef(true);

  optionsRef.current = options;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    buildSlotText(el, initialRef.current);
    readyRef.current = true;
    return () => {
      clearSlotText(el);
      readyRef.current = false;
      firstRef.current = true;
    };
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el || !readyRef.current) return;
    // The build effect already shows the mount value; skip animating it.
    if (firstRef.current) {
      firstRef.current = false;
      return;
    }
    animateSlotText(el, text, optionsRef.current);
  }, [text]);

  return (
    <span ref={ref} className={className} title={title} aria-label={text}>
      {initialRef.current}
    </span>
  );
}
