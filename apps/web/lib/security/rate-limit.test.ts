import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientIp, consume, ipFromHeaders, userKey } from './rate-limit';

let keySeq = 0;

function nextKey(label: string): string {
  keySeq += 1;
  return `test:${label}:${keySeq}`;
}

function headers(entries: Record<string, string | null>): Pick<Headers, 'get'> {
  return {
    get(name: string) {
      return entries[name.toLowerCase()] ?? null;
    },
  };
}

describe('consume', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allows the first request in a window and reports reset metadata', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);

    expect(consume(nextKey('first'), 3, 2_500)).toEqual({
      allowed: true,
      remaining: 2,
      resetAt: 3_500,
      retryAfterSeconds: 3,
    });
  });

  it('counts repeated requests against the same key until the limit is exceeded', () => {
    const key = nextKey('limit');
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(10_000);

    expect(consume(key, 2, 10_000)).toMatchObject({ allowed: true, remaining: 1 });

    now.mockReturnValue(10_250);
    expect(consume(key, 2, 10_000)).toMatchObject({ allowed: true, remaining: 0 });

    now.mockReturnValue(11_001);
    expect(consume(key, 2, 10_000)).toEqual({
      allowed: false,
      remaining: 0,
      resetAt: 20_000,
      retryAfterSeconds: 9,
    });
  });

  it('resets the bucket once the fixed window has elapsed', () => {
    const key = nextKey('reset');
    const now = vi.spyOn(Date, 'now');

    now.mockReturnValue(20_000);
    expect(consume(key, 1, 1_000).allowed).toBe(true);

    now.mockReturnValue(20_999);
    expect(consume(key, 1, 1_000).allowed).toBe(false);

    now.mockReturnValue(21_000);
    expect(consume(key, 1, 1_000)).toEqual({
      allowed: true,
      remaining: 0,
      resetAt: 22_000,
      retryAfterSeconds: 1,
    });
  });

  it('keeps separate buckets for separate keys', () => {
    const first = nextKey('separate-a');
    const second = nextKey('separate-b');
    vi.spyOn(Date, 'now').mockReturnValue(30_000);

    expect(consume(first, 1, 10_000).allowed).toBe(true);
    expect(consume(first, 1, 10_000).allowed).toBe(false);
    expect(consume(second, 1, 10_000)).toMatchObject({ allowed: true, remaining: 0 });
  });
});

describe('client IP helpers', () => {
  it("prefers Cloudflare's cf-connecting-ip over every forwarded header", () => {
    expect(
      ipFromHeaders(headers({
        'cf-connecting-ip': ' 2001:db8::7 ',
        'x-vercel-forwarded-for': '203.0.113.10',
        'x-real-ip': '198.51.100.20',
        'x-forwarded-for': '192.0.2.1, 10.0.0.2',
      })),
    ).toBe('2001:db8::7');
    expect(clientIp(new Request('https://example.test/api/search', {
      headers: { 'cf-connecting-ip': '192.0.2.99', 'x-real-ip': '198.51.100.20' },
    }))).toBe('192.0.2.99');
  });

  it('prefers the platform-injected x-vercel-forwarded-for over everything', () => {
    expect(
      ipFromHeaders(headers({
        'x-vercel-forwarded-for': ' 203.0.113.10 ',
        'x-real-ip': '198.51.100.20',
        'x-forwarded-for': '192.0.2.1, 10.0.0.2',
      })),
    ).toBe('203.0.113.10');
  });

  it('prefers x-real-ip over x-forwarded-for', () => {
    expect(
      ipFromHeaders(headers({
        'x-real-ip': ' 198.51.100.20 ',
        'x-forwarded-for': '192.0.2.1, 10.0.0.2',
      })),
    ).toBe('198.51.100.20');
  });

  it('takes the RIGHTMOST x-forwarded-for hop, not the client-appendable leftmost', () => {
    expect(
      ipFromHeaders(headers({
        'x-forwarded-for': ' 203.0.113.10, 10.0.0.2 ',
      })),
    ).toBe('10.0.0.2');
  });

  it('skips empty x-forwarded-for segments', () => {
    expect(
      ipFromHeaders(headers({
        'x-forwarded-for': ' 203.0.113.10, ',
      })),
    ).toBe('203.0.113.10');
  });

  it('uses a deterministic unknown bucket when proxy headers are absent', () => {
    expect(ipFromHeaders(headers({}))).toBe('unknown');
  });

  it('extracts the client IP from a Request object', () => {
    const request = new Request('https://example.test/search', {
      headers: { 'x-forwarded-for': '192.0.2.42' },
    });

    expect(clientIp(request)).toBe('192.0.2.42');
  });
});

describe('userKey', () => {
  it('scopes authenticated and anonymous users consistently', () => {
    expect(userKey('favorite-toggle', 'user-123')).toBe('favorite-toggle:user-123');
    expect(userKey('favorite-toggle', null)).toBe('favorite-toggle:anon');
    expect(userKey('favorite-toggle', undefined)).toBe('favorite-toggle:anon');
  });
});
