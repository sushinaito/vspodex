import { describe, expect, it } from 'vitest';
import { extractSourceSpan, extractTimestampMarks } from './clip-source-span';

const SRC = 'qI2IMvF_fXg';

describe('extractSourceSpan', () => {
  it('reads a plain t= seconds deep-link on the source URL', () => {
    const span = extractSourceSpan(
      `元動画：https://youtu.be/${SRC}?t=855\n許諾番号：02380`,
      SRC,
      480,
    );
    expect(span).toEqual({
      startSeconds: 855,
      endSeconds: 855 + 480,
      method: 'description-ts',
      confidence: 0.9,
    });
  });

  it('reads the 1h2m3s form and leaves the end open without a clip duration', () => {
    const span = extractSourceSpan(
      `本家: https://www.youtube.com/watch?v=${SRC}&t=1h2m3s`,
      SRC,
      null,
    );
    expect(span?.startSeconds).toBe(3723);
    expect(span?.endSeconds).toBeNull();
    expect(span?.confidence).toBe(0.9);
  });

  it('ignores a t= deep-link into a DIFFERENT video', () => {
    const span = extractSourceSpan(
      `元動画：https://youtu.be/${SRC}\n前回の切り抜き: https://youtu.be/AAAAAAAAAAA?t=120`,
      SRC,
      480,
    );
    expect(span).toBeNull();
  });

  it('uses bare timestamps only when they exceed the clip duration', () => {
    // 0:00/2:10 fit inside the 8-minute clip (its own chapters); 1:23:45 and
    // 1:31:00 cannot, so they are source offsets.
    const span = extractSourceSpan(
      `元動画：https://youtu.be/${SRC}\n0:00 OP\n2:10 本編\n名場面 1:23:45 と 1:31:00`,
      SRC,
      480,
    );
    expect(span?.startSeconds).toBe(83 * 60 + 45);
    expect(span?.endSeconds).toBe(91 * 60 + 480);
    expect(span?.confidence).toBe(0.6);
  });

  it('refuses bare timestamps when the clip duration is unknown', () => {
    const span = extractSourceSpan(
      `元動画：https://youtu.be/${SRC}\n名場面 1:23:45`,
      SRC,
      null,
    );
    expect(span).toBeNull();
  });

  it('combines a deep-link with mined marks into the union hull', () => {
    const span = extractSourceSpan(
      `元動画：https://youtu.be/${SRC}?t=600\nその他 0:45:00 も`,
      SRC,
      300,
    );
    expect(span?.startSeconds).toBe(600);
    expect(span?.endSeconds).toBe(2700 + 300);
    expect(span?.confidence).toBe(0.9);
  });

  it('returns null with no source id or no description', () => {
    expect(extractSourceSpan(null, SRC, 480)).toBeNull();
    expect(extractSourceSpan('text', null, 480)).toBeNull();
  });
});

describe('extractTimestampMarks', () => {
  it('parses mm:ss and h:mm:ss, dedupes, rejects implausible offsets', () => {
    expect(extractTimestampMarks('0:56 と 1:23:45 と 1:23:45 と 99:00:00')).toEqual([
      56,
      1 * 3600 + 23 * 60 + 45,
    ]);
  });

  it('does not read dates or version strings as timestamps', () => {
    expect(extractTimestampMarks('2026/08/09 12.34.56 v1.2.3')).toEqual([]);
  });
});
