import { describe, expect, it } from 'vitest';
import { visibleChannelWhere, visibleStreamWhere } from './visibility';

describe('visibility raw-SQL fragments', () => {
  it('encode the public-stream rule for default aliases', () => {
    expect(visibleStreamWhere('s', 'c')).toBe(
      "s.is_hidden = false AND c.is_active = true AND c.review_status = 'approved' AND NOT (s.platform = 'twitch' AND s.platform_video_id LIKE 'schedule:%')",
    );
  });

  it('encode the public-channel rule', () => {
    expect(visibleChannelWhere('c')).toBe(
      "c.is_active = true AND c.review_status = 'approved'",
    );
  });

  it('honour caller-supplied aliases', () => {
    expect(visibleStreamWhere('s_co', 'cco')).toBe(
      "s_co.is_hidden = false AND cco.is_active = true AND cco.review_status = 'approved' AND NOT (s_co.platform = 'twitch' AND s_co.platform_video_id LIKE 'schedule:%')",
    );
  });
});
