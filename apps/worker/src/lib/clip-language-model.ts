import { clampConfidence, type LanguageModelPrediction } from './clip-language';

/**
 * Local, quota-free language model used only when deterministic evidence
 * cannot separate Japanese from Chinese. The bundled `lid.176.ftz` model is
 * the compressed fastText language-identification model trained on Wikipedia,
 * Tatoeba and SETimes.
 *
 * Model provenance:
 * https://fasttext.cc/docs/en/language-identification.html
 * Model license: CC BY-SA 3.0
 */
let modelPromise: Promise<import('fasttext.wasm').FastText> | null = null;

async function loadModel(): Promise<import('fasttext.wasm').FastText> {
  if (!modelPromise) {
    modelPromise = (async () => {
      const { FastText } = await import('fasttext.wasm');
      const model = await FastText.create();
      await model.loadModel();
      return model;
    })();
  }
  return modelPromise;
}

/**
 * Shape raw fastText `[label, probability]` pairs into predictions.
 *
 * The probability is clamped here, at the model boundary: fastText's softmax
 * is computed in float32 and comes back as 1.0000100135803223 for a decisive
 * input, which the `language_confidence` CHECK constraint rejects. Pure and
 * exported so the clamp is testable without loading the wasm model.
 */
export function toLanguagePredictions(
  raw: Iterable<readonly [string, number]>,
): LanguageModelPrediction[] {
  return [...raw].map(([label, probability]) => ({
    language: label.replace(/^__label__/, ''),
    confidence: clampConfidence(probability),
  }));
}

export async function predictClipLanguage(text: string): Promise<readonly LanguageModelPrediction[]> {
  const model = await loadModel();
  return toLanguagePredictions(model.predict(text, 3, 0));
}
