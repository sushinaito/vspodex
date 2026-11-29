/**
 * Disable CSS transitions for one paint so a theme flip doesn't smear.
 *
 * Every control that transitions `color` / `background` / `border` / `shadow`
 * would otherwise animate together when `data-theme` changes. The recipe is
 * from the better-ui skill: inject `transition: none`, force a reflow so the
 * new colours commit under the override, then drop it on the next frame.
 */

// The glyph wrappers animate the selected mode in the same React commit as
// the theme swap. Keep that intentional feedback while suppressing page colors.
export const THEME_TRANSITION_OVERRIDE =
  '*:not(.ts-theme-toggle__icon-wrap),*::before,*::after{transition:none !important}';

export function suppressThemeTransitions(doc: Document = document): void {
  const style = doc.createElement('style');
  style.setAttribute('data-ts-theme-swap', '');
  style.append(doc.createTextNode(THEME_TRANSITION_OVERRIDE));
  doc.head.append(style);

  const flushRoot = doc.body ?? doc.documentElement;
  void flushRoot.offsetHeight;

  const raf = doc.defaultView?.requestAnimationFrame.bind(doc.defaultView);
  if (!raf) {
    style.remove();
    return;
  }
  raf(() => {
    raf(() => {
      style.remove();
    });
  });
}
