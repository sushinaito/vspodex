import { isClaudeModel } from '../llm-classify-stream';

// Primary: Claude Haiku 5.5 through the Messages API, billed to the API
// credit (CLAUDE_API_KEY, shared with the worker's reviewers). Chosen
// 2026-11-21 after the Gemini API project's prepay balance ran out (every
// call 402 from 2026-11-18). Measured on 52 production streams:
// docs/case-study-classifier.md — about 34.7k input
// tokens and $0.0036 per call, quality on par with Gemini Flash-Lite.
//
// Fallback: Gemini 3.5 Flash-Lite (GEMINI_API_KEY). It answers on the free
// tier once its project has no billing account, and a billing failure only
// pauses it (see ACCOUNT_PAUSE_MS), so it costs nothing while unavailable.
//
// The Render worker's STREAM_CLASSIFY_MODEL / STREAM_CLASSIFY_FALLBACK_MODEL
// env vars override these defaults; set STREAM_CLASSIFY_FALLBACK_MODEL=""
// to disable the secondary attempt.
export const DEFAULT_MODEL = process.env.STREAM_CLASSIFY_MODEL ?? 'claude-haiku-5-5';
export const DEFAULT_FALLBACK_MODEL =
  process.env.STREAM_CLASSIFY_FALLBACK_MODEL ?? 'gemini-3.5-flash-lite';

export interface ClassifierKeys {
  /** Gemini API key (generativelanguage.googleapis.com). */
  apiKey: string | undefined;
  /** Anthropic API key (api.anthropic.com). */
  claudeApiKey: string | undefined;
}

export function classifierKeys(env: Record<string, string | undefined> = process.env): ClassifierKeys {
  return { apiKey: env.GEMINI_API_KEY || undefined, claudeApiKey: env.CLAUDE_API_KEY || undefined };
}

export function primaryKeyName(model: string): 'CLAUDE_API_KEY' | 'GEMINI_API_KEY' {
  return isClaudeModel(model) ? 'CLAUDE_API_KEY' : 'GEMINI_API_KEY';
}

export function hasKeyFor(model: string, keys: ClassifierKeys): boolean {
  return Boolean(isClaudeModel(model) ? keys.claudeApiKey : keys.apiKey);
}
