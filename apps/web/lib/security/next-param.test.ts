import { describe, expect, it } from 'vitest';
import { sanitizeNextParam } from './next-param';

describe('sanitizeNextParam', () => {
  it('keeps ordinary same-origin paths', () => {
    expect(sanitizeNextParam('/')).toBe('/');
    expect(sanitizeNextParam('/settings')).toBe('/settings');
    expect(sanitizeNextParam('/watch/youtube/abc123?t=90')).toBe('/watch/youtube/abc123?t=90');
    expect(sanitizeNextParam('/search#results')).toBe('/search#results');
  });

  // The reported open redirect: `//attacker.example` passes a bare
  // startsWith('/') gate but resolves to an external origin.
  it('rejects protocol-relative targets', () => {
    expect(sanitizeNextParam('//attacker.example')).toBe('/');
    expect(sanitizeNextParam('//attacker.example/path')).toBe('/');
  });

  // Browsers normalise backslashes to forward slashes in the authority, so
  // `/\host` is the same attack wearing a different hat.
  it('rejects the backslash variant', () => {
    expect(sanitizeNextParam('/\\attacker.example')).toBe('/');
    expect(sanitizeNextParam('/\\/attacker.example')).toBe('/');
  });

  it('rejects absolute URLs', () => {
    expect(sanitizeNextParam('https://attacker.example')).toBe('/');
    expect(sanitizeNextParam('http://attacker.example')).toBe('/');
    expect(sanitizeNextParam('javascript:alert(1)')).toBe('/');
    expect(sanitizeNextParam('data:text/html,<script>')).toBe('/');
  });

  it('rejects empty and non-string input', () => {
    expect(sanitizeNextParam(null)).toBe('/');
    expect(sanitizeNextParam(undefined)).toBe('/');
    expect(sanitizeNextParam('')).toBe('/');
    expect(sanitizeNextParam('settings')).toBe('/');
  });

  it('never returns a value that resolves off-origin', () => {
    const base = 'https://app.example';
    const probes = [
      '//attacker.example',
      '/\\attacker.example',
      'https://attacker.example',
      '///attacker.example',
      '/\t/attacker.example',
      '/%2F%2Fattacker.example',
    ];
    for (const probe of probes) {
      const resolved = new URL(sanitizeNextParam(probe), base);
      expect(resolved.origin).toBe(base);
    }
  });
});
