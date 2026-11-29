import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_PAUSE_MS,
  CLAUDE_RESPONSE_SCHEMA,
  SYSTEM_INSTRUCTION,
  buildUserPrompt,
  classifyStreamWithLLM,
  isClaudeModel,
  resetModelPauses,
  type ClassifyStreamArgs,
} from './llm-classify-stream';
import { modelExhaustionRegistry } from './model-exhaustion';

const HAIKU = 'claude-haiku-5-5';
const FLASH = 'gemini-3.5-flash-lite';
const admitRequest = async () => ({ admitted: true as const });

const args: ClassifyStreamArgs = {
  title: '【APEX】ランク',
  description: null,
  gameNameRaw: null,
  scheduledStartAt: null,
  hostChannelId: 'h',
  hostDisplayName: 'Host',
  roster: [],
};

const VERDICT = {
  reasoning: 'title names Apex',
  streamType: 'gameplay',
  game: { canonicalName: 'Apex Legends', confidence: 0.9 },
  eventName: null,
  collaborators: [],
  overallConfidence: 0.9,
};

function claudeOk(verdict: object = VERDICT) {
  return new Response(JSON.stringify({
    stop_reason: 'end_turn',
    // Haiku 5.5 thinks by default: the answer is the text block, not content[0].
    content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: JSON.stringify(verdict) }],
    usage: { input_tokens: 100, output_tokens: 20 },
  }), { status: 200 });
}
function claudeRefusal() {
  return new Response(JSON.stringify({ stop_reason: 'refusal', content: [], stop_details: { type: 'refusal', category: null } }), { status: 200 });
}
function claudeError(status: number, type: string, message = 'x', extra: object = {}, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({ type: 'error', error: { type, message, ...extra } }), { status, headers });
}
function geminiOk() {
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: JSON.stringify({ ...VERDICT, streamType: 'chat', game: { canonicalName: null, confidence: 0 } }) }] } }],
  }), { status: 200 });
}
function gemini402() {
  return new Response(JSON.stringify({ error: { code: 402, status: 'RESOURCE_EXHAUSTED', message: 'Your prepayment credits are depleted.' } }), { status: 402 });
}
function urlOf(call: unknown[]) {
  return String(call[0]);
}
function bodyOf(call: unknown[]) {
  return JSON.parse((call[1] as RequestInit).body as string);
}

beforeEach(() => {
  modelExhaustionRegistry.clear();
  resetModelPauses();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  modelExhaustionRegistry.clear();
  resetModelPauses();
});

describe('isClaudeModel', () => {
  it('routes claude-* ids to Anthropic and everything else to Gemini', () => {
    expect(isClaudeModel(HAIKU)).toBe(true);
    expect(isClaudeModel(FLASH)).toBe(false);
    expect(isClaudeModel('gemma-4-26b-a4b-it')).toBe(false);
  });
});

describe('Claude request', () => {
  it('sends the production prompt to the Messages API with structured output at low effort', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(claudeOk());
    vi.stubGlobal('fetch', fetchMock);
    const withThumb = { ...args, thumbnail: { data: 'AAAA', mimeType: 'image/jpeg; charset=binary' } };
    const out = await classifyStreamWithLLM(withThumb, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    const headers = init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('ck');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers['x-goog-api-key']).toBeUndefined();
    const body = bodyOf(fetchMock.mock.calls[0]!);
    expect(body.model).toBe(HAIKU);
    expect(body.system).toBe(SYSTEM_INSTRUCTION);
    expect(body.output_config).toEqual({ effort: 'low', format: { type: 'json_schema', schema: CLAUDE_RESPONSE_SCHEMA } });
    // Haiku 5.5 rejects non-default sampling parameters.
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    // Thinking counts toward max_tokens; a classification-sized cap would cut the answer off.
    expect(body.max_tokens).toBeGreaterThanOrEqual(4096);
    const content = body.messages[0].content;
    expect(body.messages).toHaveLength(1);
    expect(content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } });
    expect(content[1]).toEqual({ type: 'text', text: buildUserPrompt(withThumb) });

    expect(out.result?.streamType).toBe('gameplay');
    expect(out.result?.game.canonicalName).toBe('Apex Legends');
    if (out.result) expect(out.usedModel).toBe(HAIKU);
  });

  it('puts reasoning first so the model reasons before it picks the type', () => {
    expect(Object.keys(CLAUDE_RESPONSE_SCHEMA.properties)[0]).toBe('reasoning');
    expect(CLAUDE_RESPONSE_SCHEMA.additionalProperties).toBe(false);
    expect(CLAUDE_RESPONSE_SCHEMA.properties.game.additionalProperties).toBe(false);
    expect(CLAUDE_RESPONSE_SCHEMA.properties.collaborators.items.additionalProperties).toBe(false);
    expect([...CLAUDE_RESPONSE_SCHEMA.required].sort()).toEqual(
      ['collaborators', 'eventName', 'game', 'overallConfidence', 'reasoning', 'streamType'],
    );
  });

  it('states nullable fields as anyOf string-or-null, the form structured outputs accept', () => {
    const nullableString = { anyOf: [{ type: 'string' }, { type: 'null' }] };
    expect(CLAUDE_RESPONSE_SCHEMA.properties.game.properties.canonicalName).toEqual(nullableString);
    expect(CLAUDE_RESPONSE_SCHEMA.properties.eventName).toEqual(nullableString);
    expect(CLAUDE_RESPONSE_SCHEMA.properties.collaborators.items.properties.suggestedChannelId).toEqual(nullableString);
    // Gemini's `nullable: true` is not part of the accepted subset.
    expect(JSON.stringify(CLAUDE_RESPONSE_SCHEMA)).not.toContain('"nullable"');
  });

  it('sends text only when the thumbnail type is not one Claude accepts', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(claudeOk());
    vi.stubGlobal('fetch', fetchMock);
    await classifyStreamWithLLM({ ...args, thumbnail: { data: 'AAAA', mimeType: 'image/avif' } }, {
      admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU,
    });
    const content = bodyOf(fetchMock.mock.calls[0]!).messages[0].content;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe('text');
  });

  it('keeps the Gemini request unchanged when Gemini is the model', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(geminiOk());
    vi.stubGlobal('fetch', fetchMock);
    await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: FLASH });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('generativelanguage.googleapis.com');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('gk');
    expect(bodyOf(fetchMock.mock.calls[0]!).generationConfig.temperature).toBe(0.1);
  });
});

describe('Claude refusal', () => {
  it('lets a model from the other provider try once and keeps its answer', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(claudeRefusal()).mockResolvedValueOnce(geminiOk());
    vi.stubGlobal('fetch', fetchMock);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU, fallbackModel: FLASH });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(urlOf(fetchMock.mock.calls[1]!)).toContain('generativelanguage.googleapis.com');
    expect(out.result?.streamType).toBe('chat');
    if (out.result) expect(out.usedModel).toBe(FLASH);
  });

  it('reports the primary refusal when the other provider also fails', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(claudeRefusal()).mockResolvedValueOnce(gemini402());
    vi.stubGlobal('fetch', fetchMock);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU, fallbackModel: FLASH });
    expect(out.result).toBeNull();
    if (out.result === null) {
      expect(out.blocked).toBe(true);
      expect(out.blockedModel).toBe(HAIKU);
    }
  });

  it('reports the primary refusal without a fallback request when the fallback is paused', async () => {
    const pause = vi.fn().mockResolvedValueOnce(gemini402());
    vi.stubGlobal('fetch', pause);
    await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: FLASH });
    const fetchMock = vi.fn().mockResolvedValueOnce(claudeRefusal());
    vi.stubGlobal('fetch', fetchMock);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU, fallbackModel: FLASH });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    if (out.result === null) expect(out.blockedModel).toBe(HAIKU);
  });
});

describe('account-level failures pause the model', () => {
  it('pauses Gemini after a prepay 402 so later streams send it nothing', async () => {
    const first = vi.fn().mockResolvedValueOnce(gemini402()).mockResolvedValueOnce(claudeOk());
    vi.stubGlobal('fetch', first);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: FLASH, fallbackModel: HAIKU });
    expect(first).toHaveBeenCalledTimes(2); // 402 is not retried
    if (out.result) expect(out.usedModel).toBe(HAIKU);

    const second = vi.fn().mockResolvedValueOnce(claudeOk());
    vi.stubGlobal('fetch', second);
    await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: FLASH, fallbackModel: HAIKU });
    expect(second).toHaveBeenCalledTimes(1);
    expect(urlOf(second.mock.calls[0]!)).toBe('https://api.anthropic.com/v1/messages');
  });

  it('defers the whole call with no request while every model is paused', async () => {
    const first = vi.fn().mockResolvedValueOnce(claudeError(402, 'billing_error')).mockResolvedValueOnce(gemini402());
    vi.stubGlobal('fetch', first);
    await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU, fallbackModel: FLASH });

    const second = vi.fn();
    vi.stubGlobal('fetch', second);
    const now = Date.now();
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU, fallbackModel: FLASH });
    expect(second).not.toHaveBeenCalled();
    expect(out.result).toBeNull();
    if (out.result === null) {
      expect(out.blocked).toBe(false);
      expect(out.retryAt).toBeGreaterThan(now);
      expect(out.retryAt).toBeLessThanOrEqual(now + ACCOUNT_PAUSE_MS + 1000);
    }
  });

  it.each([
    ['401 authentication', () => claudeError(401, 'authentication_error')],
    ['403 permission', () => claudeError(403, 'permission_error')],
    ['404 unknown model', () => claudeError(404, 'not_found_error')],
    ['400 low credit balance', () => claudeError(400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.')],
    ['429 monthly spend cap', () => claudeError(429, 'rate_limit_error', 'spend cap', { details: { error_code: 'enforced_spend_limit_reached' } })],
  ])('pauses Claude after %s and uses the fallback', async (_name, failure) => {
    const first = vi.fn().mockResolvedValueOnce(failure()).mockResolvedValueOnce(geminiOk());
    vi.stubGlobal('fetch', first);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU, fallbackModel: FLASH });
    expect(first).toHaveBeenCalledTimes(2);
    if (out.result) expect(out.usedModel).toBe(FLASH);

    const second = vi.fn().mockResolvedValueOnce(geminiOk());
    vi.stubGlobal('fetch', second);
    await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU, fallbackModel: FLASH });
    expect(second).toHaveBeenCalledTimes(1);
    expect(urlOf(second.mock.calls[0]!)).toContain('generativelanguage.googleapis.com');
  });

  it('does not pause on an ordinary 400 request error', async () => {
    const first = vi.fn().mockResolvedValueOnce(claudeError(400, 'invalid_request_error', 'messages: bad shape'));
    vi.stubGlobal('fetch', first);
    await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU });
    const second = vi.fn().mockResolvedValueOnce(claudeOk());
    vi.stubGlobal('fetch', second);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU });
    expect(second).toHaveBeenCalledTimes(1);
    expect(out.result?.streamType).toBe('gameplay');
  });

  it('tries the paused model again once the pause has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-21T00:00:00Z'));
    const first = vi.fn().mockResolvedValueOnce(claudeError(402, 'billing_error'));
    vi.stubGlobal('fetch', first);
    await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU });

    vi.setSystemTime(new Date(Date.parse('2026-11-21T00:00:00Z') + ACCOUNT_PAUSE_MS + 1));
    const second = vi.fn().mockResolvedValueOnce(claudeOk());
    vi.stubGlobal('fetch', second);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU });
    expect(second).toHaveBeenCalledTimes(1);
    expect(out.result?.streamType).toBe('gameplay');
  });

  it('keeps a paused model silent for 30 minutes, then lets it try again', async () => {
    const t0 = Date.parse('2026-11-21T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(t0));
    const admit = vi.fn(admitRequest);
    const first = vi.fn().mockResolvedValueOnce(claudeError(402, 'billing_error'));
    vi.stubGlobal('fetch', first);
    await classifyStreamWithLLM(args, { admitRequest: admit, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU });
    expect(admit).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(t0 + 30 * 60_000 - 1_000));
    const during = vi.fn();
    vi.stubGlobal('fetch', during);
    await classifyStreamWithLLM(args, { admitRequest: admit, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU });
    expect(during).not.toHaveBeenCalled();
    expect(admit).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(t0 + 30 * 60_000 + 1_000));
    const after = vi.fn().mockResolvedValueOnce(claudeOk());
    vi.stubGlobal('fetch', after);
    await classifyStreamWithLLM(args, { admitRequest: admit, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU });
    expect(after).toHaveBeenCalledTimes(1);
    expect(admit).toHaveBeenCalledTimes(2);
  });

  it('sends nothing to a model whose API key is missing and uses the fallback', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(geminiOk());
    vi.stubGlobal('fetch', fetchMock);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', model: HAIKU, fallbackModel: FLASH });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urlOf(fetchMock.mock.calls[0]!)).toContain('generativelanguage.googleapis.com');
    if (out.result) expect(out.usedModel).toBe(FLASH);
  });
});

// The tick stops its whole batch, without a per-stream cooldown, whenever the
// result carries `retryAt`. A failure that belongs to one stream (a bad image,
// an answer that fails the schema) must therefore never come back with the
// fallback's pause attached, or that stream would head every batch and stall
// the queue while the fallback is down (review round 1, P1).
describe('a stream-specific primary failure while the fallback is unavailable', () => {
  const badImage = () => claudeError(400, 'invalid_request_error', 'messages.0.content.0.image: could not process image');

  function expectStreamFailure(out: Awaited<ReturnType<typeof classifyStreamWithLLM>>) {
    expect(out.result).toBeNull();
    if (out.result === null) {
      expect(out.blocked).toBe(false);
      expect(out.retryAt).toBeUndefined();
      expect(out.allExhausted).toBeFalsy();
    }
  }

  it('stays a per-stream failure when the fallback is already paused', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(gemini402()));
    await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: FLASH });

    const fetchMock = vi.fn().mockResolvedValueOnce(badImage());
    vi.stubGlobal('fetch', fetchMock);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU, fallbackModel: FLASH });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectStreamFailure(out);
  });

  it('stays a per-stream failure when this request is the one that pauses the fallback', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(badImage()).mockResolvedValueOnce(gemini402());
    vi.stubGlobal('fetch', fetchMock);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU, fallbackModel: FLASH });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expectStreamFailure(out);
  });

  it('stays a per-stream failure when the fallback has no API key', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(badImage());
    vi.stubGlobal('fetch', fetchMock);
    const out = await classifyStreamWithLLM(args, { admitRequest, claudeApiKey: 'ck', model: HAIKU, fallbackModel: FLASH });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectStreamFailure(out);
  });

  it('stays a per-stream failure when the fallback is daily-exhausted', async () => {
    modelExhaustionRegistry.markExhausted(FLASH);
    const fetchMock = vi.fn().mockResolvedValueOnce(badImage());
    vi.stubGlobal('fetch', fetchMock);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU, fallbackModel: FLASH });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectStreamFailure(out);
  });

  it('still defers globally when the primary itself became unavailable', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(claudeError(402, 'billing_error')).mockResolvedValueOnce(gemini402());
    vi.stubGlobal('fetch', fetchMock);
    const now = Date.now();
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU, fallbackModel: FLASH });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out.result).toBeNull();
    if (out.result === null) expect(out.retryAt).toBeGreaterThan(now);
  });
});

describe('Claude transient errors', () => {
  it.each([
    ['529 overloaded', () => claudeError(529, 'overloaded_error')],
    ['500 api error', () => claudeError(500, 'api_error')],
    ['429 rate limit', () => claudeError(429, 'rate_limit_error', 'input tokens per minute', {}, { 'retry-after': '0' })],
  ])('retries after %s', async (_name, failure) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(failure()).mockResolvedValueOnce(claudeOk());
    vi.stubGlobal('fetch', fetchMock);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out.result?.streamType).toBe('gameplay');
  });

  it('admits every retry through the request budget', async () => {
    const admit = vi.fn(admitRequest);
    const fetchMock = vi.fn().mockResolvedValueOnce(claudeError(529, 'overloaded_error')).mockResolvedValueOnce(claudeOk());
    vi.stubGlobal('fetch', fetchMock);
    await classifyStreamWithLLM(args, { admitRequest: admit, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU });
    expect(admit).toHaveBeenCalledTimes(2);
    expect(admit).toHaveBeenNthCalledWith(1, HAIKU);
  });

  it('treats a max_tokens cut-off as a retryable failure, not a refusal', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"reasoning":"cut' }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await classifyStreamWithLLM(args, { admitRequest, apiKey: 'gk', claudeApiKey: 'ck', model: HAIKU });
    expect(out.result).toBeNull();
    if (out.result === null) expect(out.blocked).toBe(false);
  });
});
