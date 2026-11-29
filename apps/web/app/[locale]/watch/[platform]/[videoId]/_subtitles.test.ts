import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const source = readFileSync(fileURLToPath(new URL('./_subtitles.tsx', import.meta.url)), 'utf8');

describe('subtitle strip feedback identity', () => {
  it('reports the raw stored end time rather than the display-extended end time', () => {
    expect(source).toMatch(/rawE: storedCue\.e/);
    expect(source).toMatch(/setFeedbackCue\(\{ \.\.\.cue, e: cue\.rawE \?\? cue\.e \}\)/);
  });

  it('binds feedback to the immutable API revision and hides it for legacy cached responses', () => {
    expect(source).toMatch(/trackRevision=\{file\.revision\}/);
    // `file` is absent while live subtitles wait for their first line, hence `?.`.
    expect(source).toMatch(/signedIn && file\?\.revision/);
    expect(source).toMatch(/feedbackCue && file\?\.revision/);
  });
});
