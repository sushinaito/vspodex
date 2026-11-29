'use client';

import type { ReactNode } from 'react';
import { LiveDot } from './icon';
import { useI18n } from '@/components/i18n-provider';

interface StatItem {
  label: string;
  value: ReactNode;
  /** Right-align this stat to push it to the strip's far edge. */
  trailing?: boolean;
  /** Render a small live dot before the value. */
  pulse?: boolean;
  /** Render the value in monospace (used for the JST clock). */
  mono?: boolean;
}

export function StatStrip({ stats }: { stats: StatItem[] }) {
  const { t } = useI18n();
  return (
    <div className="ts-cs-stat-strip" role="group" aria-label={t('stream.pageStatsAria')}>
      {stats.map((s, i) => (
        <div
          key={`${s.label}-${i}`}
          className={`ts-cs-stat${s.mono ? ' ts-cs-stat--clock' : ''}`}
          style={s.trailing ? { marginLeft: 'auto' } : undefined}
        >
          <div className="ts-cs-stat__num">
            {s.pulse && <LiveDot size={6} />}
            <span>{s.value}</span>
          </div>
          <div className="ts-cs-stat__lbl">{s.label}</div>
        </div>
      ))}
    </div>
  );
}
