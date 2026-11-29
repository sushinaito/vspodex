'use client';

import type { CSSProperties } from 'react';

interface Props {
  /** Number of bars. 3 by default — matches the queue/list indicator. */
  bars?: 3 | 4;
  /** Renders as paused (frozen + dimmed) when false. */
  playing?: boolean;
  /** Pixel height of the glyph. Width scales accordingly. */
  size?: number;
  className?: string;
  style?: CSSProperties;
}

export function EqGlyph({ bars = 3, playing = true, size = 12, className, style }: Props) {
  const cls = `ts-music-eq${playing ? '' : ' is-paused'}${className ? ` ${className}` : ''}`;
  return (
    <span
      className={cls}
      style={{ '--ts-eq-size': `${size}px`, ...style } as CSSProperties}
      aria-hidden
    >
      {Array.from({ length: bars }).map((_, i) => (
        <i key={i} />
      ))}
    </span>
  );
}
