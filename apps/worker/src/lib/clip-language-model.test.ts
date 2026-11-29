import { describe, expect, it } from 'vitest';
import { predictClipLanguage, toLanguagePredictions } from './clip-language-model';

describe('predictClipLanguage', () => {
  it('loads the bundled model and distinguishes kana-free Japanese from Chinese', async () => {
    const [prediction] = await predictClipLanguage('日本語');

    expect(prediction?.language).toBe('ja');
    expect(prediction?.confidence).toBeGreaterThan(0.65);
  });

  it('never returns a confidence outside [0, 1]', async () => {
    // The model boundary is where the overshoot enters; every downstream
    // write assumes the [0, 1] contract the CHECK constraint enforces.
    for (const text of ['日本語', '這個遊戲真的太難了', 'hello world', '最強']) {
      for (const prediction of await predictClipLanguage(text)) {
        expect(prediction.confidence).toBeGreaterThanOrEqual(0);
        expect(prediction.confidence).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe('toLanguagePredictions', () => {
  it('strips the __label__ prefix and clamps a float32 overshoot to 1', () => {
    // 1.0000100135803223 is the literal value fastText returned in
    // production; Postgres rejected the row it was written into.
    expect(toLanguagePredictions(new Map([['__label__ja', 1.0000100135803223]]))).toEqual([
      { language: 'ja', confidence: 1 },
    ]);
  });

  it('clamps a negative probability to 0', () => {
    expect(toLanguagePredictions([['__label__zh', -0.0001]])).toEqual([
      { language: 'zh', confidence: 0 },
    ]);
  });

  it('maps NaN to 0 so it can neither be persisted nor win the vote', () => {
    expect(toLanguagePredictions([['__label__en', NaN]])).toEqual([
      { language: 'en', confidence: 0 },
    ]);
  });

  it('keeps in-range probabilities and their order', () => {
    expect(
      toLanguagePredictions([
        ['__label__ja', 0.77],
        ['__label__zh', 0.23],
      ]),
    ).toEqual([
      { language: 'ja', confidence: 0.77 },
      { language: 'zh', confidence: 0.23 },
    ]);
  });
});
