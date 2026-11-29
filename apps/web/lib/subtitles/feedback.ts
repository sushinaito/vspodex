export const SUBTITLE_FEEDBACK_REASONS = [
  'transcription',
  'translation',
  'name_or_term',
  'missing_or_extra',
  'timing',
] as const;

export type SubtitleFeedbackReason = (typeof SUBTITLE_FEEDBACK_REASONS)[number];

export interface ReportableSubtitleCue {
  s: number;
  e: number;
  ja: string;
  zh: string;
}

export function isSubtitleFeedbackReason(value: unknown): value is SubtitleFeedbackReason {
  return (
    typeof value === 'string' &&
    SUBTITLE_FEEDBACK_REASONS.includes(value as SubtitleFeedbackReason)
  );
}
