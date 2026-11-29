import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/components/i18n-provider';

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ prefetch: () => {}, push: () => {} }),
}));

vi.mock('@/components/auth/viewer-provider', () => ({
  useViewer: () => ({
    ready: true,
    supabaseUserId: null,
    profile: null,
    profileReady: true,
  }),
}));

import { ConsoleMobileNav } from './mobile-nav';
import { en as enDict } from '@/lib/locales/en';
import { ja as jaDict } from '@/lib/locales/ja';
import { zhHans as zhHansDict } from '@/lib/locales/zh-hans';
import { zhHant as zhHantDict } from '@/lib/locales/zh-hant';

const sheetCss = readFileSync(new URL('../../app/globals.css', import.meta.url), 'utf8');

function render() {
  return renderToStaticMarkup(
    <I18nProvider locale="zh-Hant">
      <ConsoleMobileNav />
    </I18nProvider>,
  );
}

describe('ConsoleMobileNav bar', () => {
  // Owner, 2026-10-09: six buttons, with the news page between Music and All channels.
  it('shows six buttons: Live, Clips, Music, News, All channels, Menu', () => {
    const html = render();
    const start = html.indexOf('ts-mobile-nav ts-glass');
    const bar = html.slice(start, html.indexOf('</nav>', start));
    const labels = [...bar.matchAll(/class="ts-mobile-nav__label">([^<]*)</g)].map((m) => m[1]);
    expect(labels).toEqual(['直播中', '剪輯', '音樂', '活動消息', '所有頻道', '選單']);
    expect(bar).toContain('href="/events"');
  });

  it('lays the bar out in six equal columns', () => {
    const block = sheetCss.slice(sheetCss.indexOf('@media (max-width: 900px) {\n  .ts-mobile-nav {'));
    expect(block.slice(0, block.indexOf('}'))).toContain('grid-template-columns: repeat(6, minmax(0, 1fr));');
  });

  it('uses short bar labels that fit a sixth of a phone in every language', () => {
    const dicts = { en: enDict, ja: jaDict, 'zh-Hant': zhHantDict, 'zh-Hans': zhHansDict };
    expect(Object.fromEntries(Object.entries(dicts).map(([l, d]) => [l, [d['nav.barNews'], d['nav.barChannels']]]))).toEqual({
      en: ['News', 'Channels'],
      ja: ['ニュース', 'チャンネル'],
      'zh-Hant': ['活動消息', '所有頻道'],
      'zh-Hans': ['活动消息', '所有频道'],
    });
    // The page itself is 活動消息 in Taiwan Chinese (owner, 2026-10-09).
    expect([zhHantDict['nav.news'], zhHantDict['news.title'], zhHansDict['nav.news'], zhHansDict['news.title']]).toEqual(['活動消息', '活動消息', '活动消息', '活动消息']);
  });
});

describe('ConsoleMobileNav sheet', () => {
  it('keeps the blur on an empty layer beside the menu, not around it', () => {
    // The browser fixture supplies its own HTML, so only rendering this real
    // component can catch JSX accidentally moved inside the frost layer.
    const html = render();
    const frostAt = html.indexOf('ts-mobile-menu-sheet__frost');
    const panelAt = html.indexOf('ts-mobile-menu-sheet__panel');
    expect(frostAt).toBeGreaterThan(-1);
    expect(panelAt).toBeGreaterThan(frostAt);
    expect(html).toContain('class="ts-mobile-menu-sheet__frost" aria-hidden="true"></div>');
    const panel = html.slice(panelAt);
    expect(panel).toContain('直播中');
    expect(html.slice(frostAt, panelAt)).not.toContain('直播中');
  });

  it('keeps menu content visible with separate blur and fallback layers', () => {
    // The Chrome fixture checks a settled body marker, not the header/footer
    // or iOS dropping interrupted independent fades after rapid taps.
    for (const selector of [
      '.ts-mobile-menu-sheet__body',
      '.ts-mobile-menu-sheet__bar',
      '.ts-mobile-menu-sheet__foot',
    ]) {
      for (const block of rules(sheetCss, selector)) {
        expect(block, selector).not.toMatch(/opacity:\s*0/);
      }
    }
    // Correct JSX alone cannot prevent CSS moving blur onto the content-bearing
    // wrapper, which can consume its descendants on interrupted iOS animations.
    for (const block of rules(sheetCss, '.ts-mobile-menu-sheet.is-open')) {
      expect(block).not.toMatch(/backdrop-filter:\s*blur/);
    }
    const frost = rules(sheetCss, '.ts-mobile-menu-sheet.is-open .ts-mobile-menu-sheet__frost');
    expect(frost.some((block) => /backdrop-filter:\s*blur\(24px\)/.test(block))).toBe(true);
    // Failure mode: manual `-webkit-backdrop-filter` placed AFTER standard
    // `backdrop-filter` causes Next 16 CSS minification to compile the open
    // frost rule to an empty body in production. Never allow reversed order.
    for (const block of frost) {
      const stdIdx = block.search(/(?<![a-z-])backdrop-filter\s*:/);
      const webkitIdx = block.search(/-webkit-backdrop-filter\s*:/);
      if (stdIdx !== -1 && webkitIdx !== -1) {
        expect(webkitIdx, 'manual -webkit-backdrop-filter must not trail backdrop-filter').toBeLessThan(stdIdx);
      }
    }
    // High-opacity frost surface (~96% var(--ts-bg-elev)) ensures legibility
    // regardless of backdrop-filter support, matching __bar and __foot.
    const baseFrost = rules(sheetCss, '.ts-mobile-menu-sheet__frost');
    expect(baseFrost.some((block) => /background:\s*var\(--ts-bg-elev\)/.test(block))).toBe(true);
    // Reduced-motion drops blur; it must raise background opacity to solid var(--ts-bg).
    const reducedMotion = fallbackFills(sheetCss, 'prefers-reduced-motion');
    expect(reducedMotion).toMatch(/\.ts-mobile-menu-sheet\.is-open\s+\.ts-mobile-menu-sheet__frost[\s\S]*?background:\s*var\(--ts-bg\)/);
    // A tinted pixel also satisfies the Chrome fixture's "covered" assertion.
    // Keep each fallback rule present on frost, not just the normal tint.
    expect(fallbackFills(sheetCss, '@supports not')).toContain('.ts-mobile-menu-sheet__frost');
    expect(fallbackFills(sheetCss, 'prefers-reduced-transparency')).toContain(
      '.ts-mobile-menu-sheet__frost',
    );
  });
});

/** Declaration blocks whose selector list contains `selector` exactly. */
function rules(css: string, selector: string): string[] {
  const found = ruleBlocks(css).filter((block) => selectorList(block.selectors).includes(selector));
  if (found.length === 0) throw new Error(`missing rule ${selector}`);
  return found.map((block) => `${block.selectors}{${block.body}}`);
}

function selectorList(selectors: string): string[] {
  return selectors.split(',').map((part) => part.trim()).filter(Boolean);
}

/** Top-level and at-rule-nested style rules, comments stripped. */
function ruleBlocks(css: string): { selectors: string; body: string }[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks: { selectors: string; body: string }[] = [];
  let cursor = 0;
  while (cursor < stripped.length) {
    const open = stripped.indexOf('{', cursor);
    if (open < 0) break;
    let depth = 1;
    let end = open + 1;
    while (end < stripped.length && depth > 0) {
      if (stripped[end] === '{') depth += 1;
      else if (stripped[end] === '}') depth -= 1;
      end += 1;
    }
    const header = stripped.slice(cursor, open).trim();
    const body = stripped.slice(open + 1, end - 1);
    if (header.startsWith('@')) blocks.push(...ruleBlocks(body));
    else if (header) blocks.push({ selectors: header, body });
    cursor = end;
  }
  return blocks;
}

/** Bodies of every at-rule whose prelude contains `prelude`. */
function fallbackFills(css: string, prelude: string): string {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const bodies: string[] = [];
  let from = 0;
  while (from < stripped.length) {
    const at = stripped.indexOf(prelude, from);
    if (at < 0) break;
    const open = stripped.indexOf('{', at);
    let depth = 1;
    let end = open + 1;
    while (end < stripped.length && depth > 0) {
      if (stripped[end] === '{') depth += 1;
      else if (stripped[end] === '}') depth -= 1;
      end += 1;
    }
    bodies.push(stripped.slice(open, end));
    from = end;
  }
  if (bodies.length === 0) throw new Error(`missing ${prelude}`);
  return bodies.join('\n');
}
