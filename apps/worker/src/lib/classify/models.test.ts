import { afterEach, describe, expect, it, vi } from 'vitest';

async function load() {
  vi.resetModules();
  return import('./models');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('classifier model defaults', () => {
  it('classifies with Claude Haiku 5.5 and falls back to Gemini Flash-Lite', async () => {
    vi.stubEnv('STREAM_CLASSIFY_MODEL', undefined as unknown as string);
    vi.stubEnv('STREAM_CLASSIFY_FALLBACK_MODEL', undefined as unknown as string);
    delete process.env.STREAM_CLASSIFY_MODEL;
    delete process.env.STREAM_CLASSIFY_FALLBACK_MODEL;
    const m = await load();
    expect(m.DEFAULT_MODEL).toBe('claude-haiku-5-5');
    expect(m.DEFAULT_FALLBACK_MODEL).toBe('gemini-3.5-flash-lite');
  });

  it('keeps the environment overrides, including an empty fallback that disables it', async () => {
    vi.stubEnv('STREAM_CLASSIFY_MODEL', 'gemini-3.5-flash-lite');
    vi.stubEnv('STREAM_CLASSIFY_FALLBACK_MODEL', '');
    const m = await load();
    expect(m.DEFAULT_MODEL).toBe('gemini-3.5-flash-lite');
    expect(m.DEFAULT_FALLBACK_MODEL).toBe('');
  });
});

describe('classifierKeys', () => {
  it('reads the Gemini and Claude keys and names the one the primary needs', async () => {
    const { classifierKeys, primaryKeyName } = await load();
    expect(classifierKeys({ GEMINI_API_KEY: 'g', CLAUDE_API_KEY: 'c' })).toEqual({ apiKey: 'g', claudeApiKey: 'c' });
    expect(classifierKeys({ GEMINI_API_KEY: '', CLAUDE_API_KEY: '' })).toEqual({ apiKey: undefined, claudeApiKey: undefined });
    expect(primaryKeyName('claude-haiku-5-5')).toBe('CLAUDE_API_KEY');
    expect(primaryKeyName('gemini-3.5-flash-lite')).toBe('GEMINI_API_KEY');
  });

  it('reports the primary key as missing only for the provider the primary uses', async () => {
    const { hasKeyFor } = await load();
    expect(hasKeyFor('claude-haiku-5-5', { apiKey: 'g', claudeApiKey: undefined })).toBe(false);
    expect(hasKeyFor('claude-haiku-5-5', { apiKey: undefined, claudeApiKey: 'c' })).toBe(true);
    expect(hasKeyFor('gemini-3.5-flash-lite', { apiKey: 'g', claudeApiKey: undefined })).toBe(true);
  });
});
