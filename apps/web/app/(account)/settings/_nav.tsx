'use client';

import { useEffect, useState } from 'react';
import { useI18n } from '@/components/i18n-provider';

interface SettingsSection {
  id: string;
  label: string;
  eyebrow?: string;
}

export function SettingsNav({ sections }: { sections: SettingsSection[] }) {
  const { t } = useI18n();
  const [active, setActive] = useState<string>(sections[0]?.id ?? '');

  useEffect(() => {
    if (sections.length === 0) return;
    const els = sections
      .map((s) => document.getElementById(`settings-${s.id}`))
      .filter((el): el is HTMLElement => el != null);
    if (els.length === 0) return;

    // Pick whichever section has its top closest to (but not past) the
    // viewport's "reading line" — feels like the section the user is
    // actually looking at, not the one barely peeking in from the bottom.
    const onScroll = () => {
      const readingLine = window.innerHeight * 0.3;
      let current = els[0]!.id;
      for (const el of els) {
        const rect = el.getBoundingClientRect();
        if (rect.top - readingLine <= 0) current = el.id;
      }
      const trimmed = current.replace(/^settings-/, '');
      setActive((prev) => (prev === trimmed ? prev : trimmed));
    };

    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [sections]);

  // Group sections by their eyebrow so the nav reads as
  // "Personal · Profile / Appearance / Oshi" rather than a flat list. Groups
  // keep first-appearance order, so an eyebrow never heads two groups.
  const grouped: { eyebrow: string | undefined; items: SettingsSection[] }[] = [];
  for (const s of sections) {
    const group = grouped.find((g) => g.eyebrow === s.eyebrow);
    if (group) group.items.push(s);
    else grouped.push({ eyebrow: s.eyebrow, items: [s] });
  }

  const handleClick = (id: string) => (event: React.MouseEvent<HTMLAnchorElement>) => {
    const el = document.getElementById(`settings-${id}`);
    if (!el) return;
    event.preventDefault();
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    history.replaceState(null, '', `#settings-${id}`);
    setActive(id);
  };

  return (
    <aside className="ts-settings-nav" aria-label={t('settings.navAriaLabel')}>
      {grouped.map((group, idx) => (
        <div key={idx} className="ts-settings-nav__group">
          {group.eyebrow && (
            <p className="ts-settings-nav__eyebrow">{group.eyebrow}</p>
          )}
          <ul className="ts-settings-nav__list">
            {group.items.map((s) => (
              <li key={s.id}>
                <a
                  href={`#settings-${s.id}`}
                  className="ts-settings-nav__link"
                  data-active={active === s.id ? 'true' : undefined}
                  onClick={handleClick(s.id)}
                >
                  {s.label}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </aside>
  );
}
