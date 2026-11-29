import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { en } from '@/lib/locales/en';
import { ja } from '@/lib/locales/ja';
import { zhHans } from '@/lib/locales/zh-hans';
import { zhHant } from '@/lib/locales/zh-hant';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const globalsCss = read('./globals.css');
const clipsCss = read('./[locale]/clips/clips.css');
const channelsCss = read('./[locale]/channels/channels.css');
const categoryCss = read('./[locale]/category/category.css');
const searchCss = read('./[locale]/search/search.css');
const songsCss = read('./[locale]/songs/songs.css');
const subtitlesCss = read('./[locale]/subtitles/subtitles.css');
const mobileWatchCss = read('./[locale]/watch/[platform]/[videoId]/mobile-watch.css');
const pageShellTsx = read('../components/console/page-shell.tsx');

/** Return declaration bodies for rules containing the exact selector. */
function ruleBodies(css: string, selector: string): string[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: string[] = [];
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
    if (header.startsWith('@')) {
      out.push(...ruleBodies(body, selector));
    } else if (header.split(',').map((s) => s.trim()).includes(selector)) {
      out.push(body);
    }
    cursor = end;
  }
  return out;
}

describe('P0/P1 UI contrast & layout polish guards', () => {
  /**
   * Failure mode: --ts-ink-mute (#71717a) fails WCAG AA (3.51–4.09:1) on every
   * dark surface; content text across the app must use --ts-ink-mute-text (>=5.2:1).
   */
  it('uses --ts-ink-mute-text instead of decorative --ts-ink-mute on dark content text', () => {
    for (const [label, css] of [
      ['clips.css', clipsCss],
      ['channels.css', channelsCss],
      ['search.css', searchCss],
      ['songs.css', songsCss],
      ['subtitles.css', subtitlesCss],
    ] as const) {
      expect(css, label).not.toMatch(/color:\s*var\(--ts-ink-mute\)/);
    }
    expect(pageShellTsx).not.toContain("'var(--ts-ink-mute)'");

    for (const selector of [
      '.ts-cs-pageheader__sub',
      '.ts-afb__trigger-key',
      '.ts-coll-head__count',
      '.ts-chdet-head__slug',
      '.ts-fol-chat__oshi-meta',
      '.ts-music-queue__item-chan',
      '.ts-music-queue__item-dur',
      '.ts-mobile-menu-sheet__label',
    ]) {
      const bodies = ruleBodies(globalsCss, selector);
      expect(bodies.length, selector).toBeGreaterThan(0);
      expect(bodies.join('\n'), selector).not.toMatch(/color:\s*var\(--ts-ink-mute\)/);
    }
  });

  /**
   * Failure mode: white text on --ts-camellia (#f02868) measures 4.03:1 on small
   * badges (<4.5:1 AA), and Twitch #9146ff measures 3.98:1 on dark surfaces.
   */
  it('uses WCAG AA badge fills (--ts-camellia-deep) and lightened Twitch purple on dark', () => {
    expect(ruleBodies(clipsCss, '.ts-clip-card__short').join('\n')).toMatch(/background:\s*var\(--ts-camellia-deep\)/);
    expect(ruleBodies(channelsCss, '.ts-cw-tile__live').join('\n')).toMatch(/background:\s*var\(--ts-camellia-deep\)/);
    expect(ruleBodies(globalsCss, '.ts-watch-collabs__partner-badge--live').join('\n')).toMatch(/background:\s*var\(--ts-camellia-deep\)/);
    expect(ruleBodies(globalsCss, '.ts-watch-event__badge--live').join('\n')).toMatch(/background:\s*var\(--ts-camellia-deep\)/);
    expect(ruleBodies(globalsCss, '.ts-fol-chat__sc').join('\n')).toMatch(/background:\s*var\(--ts-camellia-deep\)/);
    expect(ruleBodies(globalsCss, '.ts-chdet-head__meta a.ts-chdet-head__platform--twitch').join('\n')).toMatch(/color:\s*#a970ff/i);
  });

  /**
   * Failure mode: Light theme active nav / eyebrow using raw --ts-accent (#b59ae8)
   * measures ~1.8–2.1:1 on light cards; #fff on --ts-accent measures 1.78:1;
   * .ts-watch-subs--collapsed inherited dark #101116 charcoal on white light theme.
   */
  it('fixes light-theme active nav, accent-on fills, and collapsed subtitle surface', () => {
    for (const selector of [
      '.ts-cs-sidebar__item.is-active',
      '.ts-mobile-nav__item.is-active',
      '.ts-mobile-menu-sheet__item.is-active',
      '.ts-settings-nav__link[data-active=\'true\']',
      '.ts-cs-hero__eyebrow',
    ]) {
      const combined = ruleBodies(globalsCss, selector).join('\n');
      expect(combined, selector).toMatch(/color:\s*var\(--ts-accent-text\)/);
      expect(combined, selector).not.toMatch(/color:\s*var\(--ts-accent\)\s*;/);
    }

    expect(ruleBodies(clipsCss, '.ts-clips__favtoggle.is-on').join('\n')).toMatch(/color:\s*var\(--ts-accent-on\)/);
    expect(ruleBodies(globalsCss, '.ts-music-player__transport-button:hover').join('\n')).toMatch(/color:\s*var\(--ts-accent-on\)/);

    const collapsedSubs = ruleBodies(globalsCss, '.ts-watch-subs--collapsed').join('\n');
    expect(collapsedSubs).toMatch(/background:\s*var\(--ts-bg-2\)/);
    expect(collapsedSubs).toMatch(/color:\s*var\(--ts-ink\)/);
  });

  /**
   * Failure mode: header_height_includes_border invariant (60px total including 1px border).
   */
  it('preserves --ts-header-height: 60px and 1px border subtraction', () => {
    expect(globalsCss).toMatch(/--ts-header-height:\s*60px/);
    expect(globalsCss).toMatch(/height:\s*calc\(var\(--ts-header-height\)\s*-\s*1px\)/);
  });

  /**
   * Failure mode: mobile category clipping, JP name mid-katakana breaks, mobile
   * watch Share clipping & lavender live pill, and unpinned search footer.
   */
  it('keeps mobile responsive layout & sticky search footer rules intact', () => {
    expect(categoryCss).toMatch(/@media\s*\(max-width:\s*600px\)[\s\S]*?repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
    expect(ruleBodies(channelsCss, '.ts-cw-tile__name').join('\n')).toMatch(/word-break:\s*keep-all/);
    expect(ruleBodies(globalsCss, '.ts-search-all').join('\n')).toMatch(/position:\s*sticky/);
    expect(ruleBodies(mobileWatchCss, '.mw-heading .ts-pill--live').join('\n')).toMatch(/background:\s*var\(--ts-camellia-deep\)/);
    expect(ruleBodies(mobileWatchCss, '.ts-watch-mobile .ts-watch-actions--stream').join('\n')).toMatch(/flex-wrap:\s*wrap/);
  });

  /**
   * Failure mode: awkward elapsed-time label ("Started" / "開始済み") on Hero
   * and stale signed-out settings copy claiming sign-in is required for feedback.
   */
  it('fixes stream.startedLabel and removes stale feedback-login claim in settings copy', () => {
    expect(en['stream.startedLabel']).toBe('Live for');
    expect(ja['stream.startedLabel']).toBe('配信時間');
    expect(en['settings.signedOutBannerBody']).not.toMatch(/sign in[\s\S]*send feedback/i);
    expect(zhHant['settings.signedOutBannerBody']).not.toContain('並送出意見回饋');
    expect(zhHans['settings.signedOutBannerBody']).not.toContain('并提交反馈');
    expect(ja['settings.signedOutBannerBody']).not.toContain('フィードバックの送信が可能になります');
  });
});
