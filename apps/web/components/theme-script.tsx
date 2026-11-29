import { UI_PREFS_STORAGE_KEY } from '@/lib/preferences/ui-prefs';

/**
 * Applies the visitor's theme + accent to <html> before first paint, from the
 * cookies rather than from a server render.
 *
 * Why this exists: the root layout used to `await cookies()` to stamp
 * `data-theme` and `--ts-accent` onto <html>. That single read forced every
 * route in the app to render dynamically, which made Next emit
 * `cache-control: no-store` on every page — so the Vercel CDN cached nothing
 * and every visitor cost a function invocation plus a trip toward a database
 * with 60 connections. Reading the same cookies here instead lets the pages
 * be statically shell-rendered and served from the edge.
 *
 * This is the pattern `components/ui-prefs-applier.tsx` uses for
 * `data-density`, with one difference that matters: density is cosmetic
 * enough to apply in `useEffect`, but theme is not — running after
 * hydration means a dark-to-light flash on every navigation for light-theme
 * users. So this ships as a blocking inline script in <head>, which the parser
 * executes before <body> is painted.
 *
 * Only light needs stamping. `app/globals.css` defines the dark palette on
 * bare `:root` and layers light over it via `[data-theme='light']`, so markup
 * with no attribute at all is already correct for the majority case, and the
 * absent attribute never causes a flash of the wrong theme.
 *
 * Signed-in users' stored DB preferences still win, because
 * `lib/actions/profile.ts` and `lib/actions/onboarding.ts` mirror every saved
 * theme/accent change into these same cookies.
 *
 * The `lang` correction rides along for the same reason. `<html>` is rendered
 * by the root layout, which cannot read the locale cookie without un-caching
 * every route, so the served markup carries DEFAULT_LOCALE and this script
 * corrects it during head parsing — before any content is painted, and well
 * before hydration. Crawlers that execute JS see the corrected value; search
 * engines also determine language from the rendered content. Explicit locale
 * entry URLs take precedence over the saved cookie.
 */

// Kept as a string rather than a stringified function so that whatever
// minifier or transpiler runs over this file cannot rename the globals it
// touches. It runs once, before React, and must not depend on any bundle.
//
// `--ts-accent-on` is the readable foreground for text painted ON the accent
// fill, and it MUST be stamped in the same breath as `--ts-accent`: a custom
// accent with the default black foreground is exactly the unreadable pairing
// this token exists to prevent. Because both are only ever set together —
// here, by the picker in `_appearance-settings.tsx`, or by the welcome
// flow's post-save stamp in `_flow.tsx` —
// there is no code path where one moves without the other, and markup that
// runs no JS at all keeps the matched `:root` defaults from globals.css.
//
// "Hide viewer counts" (settings page) is the one localStorage preference
// read here, in its own try block: numbers the viewer asked not to see must
// not flash before <UiPrefsApplier> runs. Blocked storage leaves it unset.
//
// The luminance maths is a hand-inlined copy of `lib/accent-on.ts` (this
// script cannot import). `lib/accent-on.test.ts` re-implements the version
// below and asserts the two agree; keep them in step.
const THEME_SCRIPT = `(function(){try{
var c=document.cookie;
var t=/(?:^|;\\s*)theme=(light|dark)/.exec(c);
if(t&&t[1]==='light'){document.documentElement.dataset.theme='light';}
var a=/(?:^|;\\s*)ts-accent=(?:%23|#)([0-9a-fA-F]{6})/.exec(c);
if(a){var r=document.documentElement;r.style.setProperty('--ts-accent','#'+a[1]);
var n=parseInt(a[1],16),f=function(v){v/=255;return v<=0.04045?v/12.92:Math.pow((v+0.055)/1.055,2.4);};
var y=0.2126*f((n>>16)&255)+0.7152*f((n>>8)&255)+0.0722*f(n&255);
r.style.setProperty('--ts-accent-on',y>0.17912878474779198?'#000000':'#ffffff');}
var l=/(?:^|;\\s*)ts-locale=(zh-Hant|zh-Hans|en|ja)(?:;|$)/.exec(c);
var p=/^\\/(zh-Hant|zh-Hans|ja|en)(?:\\/|$)/.exec(location.pathname);
if(p||l){document.documentElement.lang=(p||l)[1];}
}catch(e){}
try{var u=JSON.parse(localStorage.getItem(${JSON.stringify(UI_PREFS_STORAGE_KEY)})||'null');
if(u&&u.hideViewerCounts===true){document.documentElement.setAttribute('data-hide-viewers','');}
}catch(e){}})();`;

/**
 * Render inside <head>. Deliberately not `next/script` — that defers, and a
 * deferred theme is a flash.
 */
export function ThemeScript() {
  return <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />;
}
