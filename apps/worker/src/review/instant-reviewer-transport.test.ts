import { describe, expect, it, vi } from 'vitest';
import { claudeCostUsd, createClaudeTransport, instantReviewerTools, probeClaudeTools } from './instant-reviewer';

// The production transport is the plain Messages API. Codex's v0 pilot failed
// with HTTP 400 because one tool schema used a top-level oneOf, which the API
// rejects; these tests pin the request shape and the schema rule.
describe('instant reviewer Claude transport', () => {
  it('sends Sonnet 5.5 at medium effort with a cached system prompt and the key only in x-api-key', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 }));
    const send = createClaudeTransport({ apiKey: 'test-key', fetchImpl: fetchImpl as unknown as typeof fetch });
    const out = await send({ system: 'sys', tools: [], messages: [{ role: 'user', content: 'hi' }] });
    expect(out.content[0]).toMatchObject({ type: 'text', text: 'ok' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    const headers = init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('test-key');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ model: 'claude-sonnet-5-5', output_config: { effort: 'medium' } });
    expect(body.system[0]).toMatchObject({ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } });
    expect(body.tools).toBeUndefined(); // no empty tools array for the tool-less check
    expect(String(init.body)).not.toContain('test-key');
  });

  it('reports HTTP failures without echoing the key', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":{"type":"overloaded_error"}}', { status: 529 }));
    const send = createClaudeTransport({ apiKey: 'secret-key-value', fetchImpl: fetchImpl as unknown as typeof fetch });
    const failure = await send({ system: 's', tools: [], messages: [{ role: 'user', content: 'x' }] }).then(() => null, (e: unknown) => e as Error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure?.message).toContain('529');
    expect(failure?.message).not.toContain('secret-key-value');
  });

  it('refuses a missing or multi-line key before any request', () => {
    expect(() => createClaudeTransport({ apiKey: '' })).toThrow();
    expect(() => createClaudeTransport({ apiKey: 'a\nb' })).toThrow();
  });

  it('tool schemas are objects without top-level oneOf/anyOf/allOf (the API rejects them)', () => {
    for (const tool of instantReviewerTools) {
      expect(tool.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      // The only server tool is Anthropic's bounded web search; it has no input schema.
      if ('type' in tool) { expect(tool).toMatchObject({ type: 'web_search_20250305', name: 'web_search' }); expect(tool.max_uses).toBeLessThanOrEqual(4); continue; }
      expect(tool.input_schema.type).toBe('object');
      for (const k of ['oneOf', 'anyOf', 'allOf']) expect(tool.input_schema).not.toHaveProperty(k);
    }
  });

  it('startup probe checks the real tools with the free token-count endpoint', async () => {
    const ok = vi.fn(async () => new Response('{"input_tokens":1234}', { status: 200 }));
    expect(await probeClaudeTools({ apiKey: 'k', fetchImpl: ok as unknown as typeof fetch })).toEqual({ ok: true, status: 200 });
    const [url, init] = ok.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages/count_tokens');
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe('claude-sonnet-5-5');
    expect(body.tools.map((t: { name: string }) => t.name)).toEqual(instantReviewerTools.map(t => t.name));
    const rejected = vi.fn(async () => new Response('{"error":{"message":"tools.2: oneOf not supported"}}', { status: 400 }));
    expect(await probeClaudeTools({ apiKey: 'k', fetchImpl: rejected as unknown as typeof fetch })).toMatchObject({ ok: false, status: 400 });
    const down = vi.fn(async () => { throw new Error('network'); });
    expect(await probeClaudeTools({ apiKey: 'k', fetchImpl: down as unknown as typeof fetch })).toMatchObject({ ok: false, status: 0 });
  });

  it('prices Sonnet 5.5 usage including cache writes and reads', () => {
    expect(claudeCostUsd({ input_tokens: 1_000_000 })).toBeCloseTo(2, 9);
    expect(claudeCostUsd({ output_tokens: 1_000_000 })).toBeCloseTo(10, 9);
    expect(claudeCostUsd({ cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 })).toBeCloseTo(2.6, 9);
    expect(claudeCostUsd(undefined)).toBe(0);
  });
});
