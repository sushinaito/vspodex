import { z } from 'zod';

export const subtitleAppearanceSchema = z.object({
  fontSize: z.number().int().min(12).max(64),
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  textOpacity: z.number().int().min(0).max(100),
  backgroundOpacity: z.number().int().min(0).max(100),
  showJapanese: z.boolean(),
}).strict();

export type SubtitleAppearance = z.infer<typeof subtitleAppearanceSchema>;
export const DEFAULT_SUBTITLE_APPEARANCE: SubtitleAppearance = {
  fontSize: 18,
  color: '#ffffff',
  textOpacity: 100,
  backgroundOpacity: 72,
  showJapanese: true,
};

export function parseSubtitleAppearance(value: unknown): SubtitleAppearance {
  const result = subtitleAppearanceSchema.safeParse(value);
  return result.success ? result.data : DEFAULT_SUBTITLE_APPEARANCE;
}

export function subtitleAppearanceStyle(value: SubtitleAppearance) {
  return {
    '--subs-font-size': `${value.fontSize}px`,
    '--subs-color': value.color,
    '--subs-text-opacity': value.textOpacity / 100,
    '--subs-background-opacity': `${value.backgroundOpacity}%`,
  };
}
