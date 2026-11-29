'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '@/components/i18n-provider';

interface Props {
  text: string;
  /** Number of lines to show when collapsed. Default 3. */
  lines?: number;
  className?: string;
}

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * Renders text clamped to N lines with a "Show more" / "Show less" toggle.
 * The toggle button only appears when the text actually overflows the clamp.
 */
export function ExpandableText({ text, lines = 3, className }: Props) {
  const { t } = useI18n();
  const ref = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  // YouTube descriptions sometimes ship with leading/trailing newlines that
  // would waste the first clamped lines on blank space.
  const trimmed = text.trim();

  useIsoLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Probe overflow against the clamped element. Re-runs on text change and
    // window resize so the button appears/disappears correctly when the
    // available width changes.
    const check = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [trimmed, lines]);

  return (
    <div className={className}>
      <p
        ref={ref}
        className="ts-chdet-head__desc"
        style={
          expanded
            ? undefined
            : ({
                display: '-webkit-box',
                WebkitLineClamp: lines,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
              } as React.CSSProperties)
        }
      >
        {trimmed}
      </p>
      {(overflows || expanded) && (
        <button
          type="button"
          className="ts-chdet-head__desc-toggle"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? t('common.showLess') : t('common.showMore')}
        </button>
      )}
    </div>
  );
}
