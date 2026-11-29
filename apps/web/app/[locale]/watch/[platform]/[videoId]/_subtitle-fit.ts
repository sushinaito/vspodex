/** Bounded layout work per cue/width change, independent of playback polling. */
export const SUBTITLE_FIT_STEPS = [1, 0.94, 0.88, 0.82, 0.76, 0.7] as const;

export function fitSubtitleLines(panel: HTMLElement): number {
  const line = panel.querySelector<HTMLElement>('.ts-watch-subs__zh');
  if (!line || panel.clientWidth === 0) return 1;
  let fit = 1;
  for (const step of SUBTITLE_FIT_STEPS) {
    fit = step;
    panel.style.setProperty('--subs-fit', String(step));
    const lineHeight = Number.parseFloat(getComputedStyle(line).lineHeight);
    if (line.getBoundingClientRect().height <= lineHeight * 2 + 1) break;
  }
  // At the floor, natural wrapping determines height; no line clamp.
  return fit;
}
