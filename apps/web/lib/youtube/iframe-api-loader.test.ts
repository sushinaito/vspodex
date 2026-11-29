import { describe, it } from 'vitest';
import { strict as assert } from 'node:assert';
import { loadYouTubeIframeApi, type YouTubeNamespace } from './iframe-api';

function environment() {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const scripts: Script[] = [];
  const timeouts = new Map<number, () => void>();
  const intervals = new Map<number, () => void>();
  let next = 0;
  class Script extends EventTarget {
    src = ''; async = false; removed = false;
    remove() { this.removed = true; }
  }
  const windowValue = { setTimeout(fn: () => void) { const id = ++next; timeouts.set(id, fn); return id; },
    setInterval(fn: () => void) { const id = ++next; intervals.set(id, fn); return id; },
    clearTimeout(id: number) { timeouts.delete(id); }, clearInterval(id: number) { intervals.delete(id); },
    YT: undefined as YouTubeNamespace | undefined, onYouTubeIframeAPIReady: undefined as (() => void) | undefined,
    __tsYouTubeIframeApiPromise: undefined as Promise<YouTubeNamespace> | undefined };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: windowValue });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    querySelector: () => scripts.find((s) => !s.removed) ?? null,
    createElement: () => new Script(), head: { appendChild: (script: Script) => scripts.push(script) },
  } });
  return { win: windowValue, scripts, timeouts, intervals,
    restore() {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow); else Reflect.deleteProperty(globalThis, 'window');
      if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument); else Reflect.deleteProperty(globalThis, 'document');
    },
  };
}
describe('shared loader retry ownership', () => {
  it('shares one pending script/promise between music and watch', async () => {
    const env = environment();
    try {
      const a = loadYouTubeIframeApi(); const b = loadYouTubeIframeApi();
      assert.equal(a, b); assert.equal(env.scripts.length, 1);
      env.win.YT = { Player: class {} } as unknown as YouTubeNamespace;
      env.win.onYouTubeIframeAPIReady?.(); await a;
      assert.equal(env.timeouts.size, 0); assert.equal(env.intervals.size, 0);
    } finally { env.restore(); }
  });
  it('removes its own failed script so the next explicit retry actually refetches', async () => {
    const env = environment();
    try {
      const first = loadYouTubeIframeApi(); env.scripts[0]!.dispatchEvent(new Event('error'));
      await assert.rejects(first); assert.equal(env.scripts[0]!.removed, true);
      assert.equal(env.win.__tsYouTubeIframeApiPromise, undefined);
      const second = loadYouTubeIframeApi(); assert.equal(env.scripts.length, 2);
      env.win.YT = { Player: class {} } as unknown as YouTubeNamespace;
      env.win.onYouTubeIframeAPIReady?.(); await second;
    } finally { env.restore(); }
  });
  it('a timeout settles once and clears the dead script', async () => {
    const env = environment();
    try {
      const pending = loadYouTubeIframeApi(); const timeout = [...env.timeouts.values()][0]!; timeout(); timeout();
      await assert.rejects(pending); assert.equal(env.scripts[0]!.removed, true);
      assert.equal(env.timeouts.size, 0); assert.equal(env.intervals.size, 0);
    } finally { env.restore(); }
  });
  it('restores the previous global callback instead of accumulating callback chains', async () => {
    const env = environment();
    try {
      let calls = 0; const previous = () => { calls++; }; env.win.onYouTubeIframeAPIReady = previous;
      const pending = loadYouTubeIframeApi(); env.win.YT = { Player: class {} } as unknown as YouTubeNamespace;
      env.win.onYouTubeIframeAPIReady?.(); await pending;
      assert.equal(calls, 1); assert.equal(env.win.onYouTubeIframeAPIReady, previous);
    } finally { env.restore(); }
  });
  it('contains a throwing prior integration callback and still resolves readiness', async () => {
    const env = environment();
    try {
      env.win.onYouTubeIframeAPIReady = () => { throw new Error('other integration'); };
      const pending = loadYouTubeIframeApi(); env.win.YT = { Player: class {} } as unknown as YouTubeNamespace;
      assert.doesNotThrow(() => env.win.onYouTubeIframeAPIReady?.());
      await pending;
    } finally { env.restore(); }
  });

});
