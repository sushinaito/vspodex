import { z } from 'zod';
import { MAX_ONBOARDING_FOLLOWS } from './onboarding';

/**
 * What the welcome picker is allowed to decide: which channels to follow and
 * which of them to feature. Appearance (accent, theme) is deliberately NOT
 * here — the server derives it from the profile and the featured channel, so
 * a stale client snapshot can never overwrite a choice made elsewhere.
 */
export const OnboardingSelectionSchema = z
  .object({
    followedChannelIds: z.array(z.string().uuid()).max(MAX_ONBOARDING_FOLLOWS),
    oshiChannelId: z.string().uuid().nullable(),
  })
  .superRefine((selection, ctx) => {
    if (
      selection.oshiChannelId !== null
      && !selection.followedChannelIds.includes(selection.oshiChannelId)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['oshiChannelId'],
        message: 'The featured oshi must also be followed',
      });
    }
  });

export type OnboardingSelection = z.infer<typeof OnboardingSelectionSchema>;
