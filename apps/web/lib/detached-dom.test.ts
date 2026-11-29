import { describe, expect, it } from 'vitest';
import {
  clearHost,
  DETACHED_DOM_RECOVER_KEY,
  DETACHED_DOM_RECOVER_WINDOW_MS,
  FIRST_PARTY_PLAYER_HOST_ATTR,
  FIRST_PARTY_PLAYER_HOST_PROPS,
  hasFirstPartyPlayerMounted,
  isDetachedDomNodeError,
  isDetachedDomNodeEvent,
  markDetachedDomRecover,
  planDetachedDomRecover,
  shouldReportDetachedDomError,
  stackTextFromDetachedDomHint,
} from './detached-dom';

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

function notFound(message: string, name = 'NotFoundError'): Error {
  return Object.assign(new Error(message), { name });
}

const REMOVE_CHILD = notFound(
  "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
);

describe('isDetachedDomNodeError', () => {
  it.each([
    [
      'chromium removeChild',
      notFound(
        "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
      ),
    ],
    [
      'chromium insertBefore',
      notFound(
        "Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node.",
      ),
    ],
    [
      'chromium replaceChild',
      notFound(
        "Failed to execute 'replaceChild' on 'Node': The node to be replaced is not a child of this node.",
      ),
    ],
    [
      'firefox wording',
      notFound('Node.removeChild: The node to be removed is not a child of this node'),
    ],
    ['DOMException name', notFound("Failed to execute 'removeChild' on 'Node'", 'DOMException')],
    [
      'safari webkit wording',
      notFound('The object can not be found here.'),
    ],
    [
      'legacy webkit wording',
      notFound('An attempt was made to reference a Node in a context where it does not exist.'),
    ],
    ['chromium message string', "Failed to execute 'removeChild' on 'Node'"],
    ['safari message string', 'The object can not be found here.'],
  ])('recognizes %s', (_label, error) => {
    expect(isDetachedDomNodeError(error)).toBe(true);
  });

  it('walks the cause chain one level down', () => {
    const wrapped = new Error('Rendered more hooks than during the previous render.', {
      cause: notFound(
        "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
      ),
    });
    expect(isDetachedDomNodeError(wrapped)).toBe(true);
  });

  it.each([
    ['ordinary error', new Error('canceling statement due to statement timeout')],
    ['generic NotFoundError', Object.assign(new Error('Not Found'), { name: 'NotFoundError' })],
    ['null', null],
    ['unrelated string', 'boom'],
  ])('rejects %s', (_label, error) => {
    expect(isDetachedDomNodeError(error)).toBe(false);
  });
});

describe('isDetachedDomNodeEvent', () => {
  it('matches the Safari grouping title Sentry uses for JAVASCRIPT-NEXTJS-E without originalException', () => {
    expect(
      isDetachedDomNodeEvent({
        exception: { values: [{ type: 'NotFoundError', value: 'The object can not be found here.' }] },
      }),
    ).toBe(true);
  });

  it('matches Chromium wording on the event when originalException is absent', () => {
    expect(
      isDetachedDomNodeEvent({
        exception: {
          values: [
            {
              type: 'NotFoundError',
              value:
                "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
            },
          ],
        },
      }),
    ).toBe(true);
  });

  it('does not treat an HTTP 404-shaped NotFoundError as detached DOM', () => {
    expect(
      isDetachedDomNodeEvent(
        { exception: { values: [{ type: 'NotFoundError', value: 'Not Found' }] } },
        { originalException: Object.assign(new Error('Not Found'), { name: 'NotFoundError' }) },
      ),
    ).toBe(false);
  });
});

describe('planDetachedDomRecover', () => {
  it('ignores unrelated errors without stamping storage', () => {
    const storage = new MemoryStorage();
    expect(planDetachedDomRecover(new Error('boom'), 1_000, storage)).toBe('ignore');
    expect(storage.getItem(DETACHED_DOM_RECOVER_KEY)).toBeNull();
  });

  it('auto-resets the first detached-DOM failure then shows the manual UI on the immediate second', () => {
    const storage = new MemoryStorage();
    const first = planDetachedDomRecover(REMOVE_CHILD, 1_000, storage);
    expect(first).toBe('reset');

    const second = planDetachedDomRecover(REMOVE_CHILD, 1_001, storage);
    expect(second).toBe('manual');
  });

  it('auto-resets the Safari NotFoundError wording that skipped recovery as JAVASCRIPT-NEXTJS-E', () => {
    const storage = new MemoryStorage();
    expect(
      planDetachedDomRecover(notFound('The object can not be found here.'), 1_000, storage),
    ).toBe('reset');
  });

  it('allows another automatic reset after the window', () => {
    const storage = new MemoryStorage();
    expect(planDetachedDomRecover(REMOVE_CHILD, 1_000, storage)).toBe('reset');
    expect(
      planDetachedDomRecover(REMOVE_CHILD, 1_000 + DETACHED_DOM_RECOVER_WINDOW_MS + 1, storage),
    ).toBe('reset');
  });
});

describe('markDetachedDomRecover', () => {
  it('allows the first remount and stamps the attempt', () => {
    const storage = new MemoryStorage();

    expect(markDetachedDomRecover(1_000, storage)).toBe(true);
    expect(storage.getItem(DETACHED_DOM_RECOVER_KEY)).toBe('1000');
  });

  it('refuses a second remount inside the window', () => {
    const storage = new MemoryStorage();
    markDetachedDomRecover(1_000, storage);

    expect(markDetachedDomRecover(1_000 + DETACHED_DOM_RECOVER_WINDOW_MS - 1, storage)).toBe(false);
  });
});

describe('shouldReportDetachedDomError', () => {
  it('keeps unrelated errors', () => {
    expect(shouldReportDetachedDomError(new Error('boom'), '', () => 1)).toBe(true);
  });

  it('drops extension-origin copies', () => {
    expect(
      shouldReportDetachedDomError(REMOVE_CHILD, 'chrome-extension://abc/content.js', () => 0),
    ).toBe(false);
    expect(
      shouldReportDetachedDomError(
        notFound('The object can not be found here.'),
        'safari-web-extension://abc/content.js',
        () => 0,
      ),
    ).toBe(false);
  });

  it('keeps dev-shaped first-party player stacks even when the sampler would drop', () => {
    expect(
      shouldReportDetachedDomError(
        REMOVE_CHILD,
        'apps/web/lib/detached-dom.ts:clearHost',
        () => 1,
      ),
    ).toBe(true);
  });

  it('keeps a production-shaped stack while a first-party player is mounted', () => {
    // Every production frame is a hashed chunk URL — nothing in it says
    // "player" — so the mounted-player flag has to carry the decision.
    const prodStack = [
      'https://tsubaki.example/_next/static/chunks/4f3a9c1e.js',
      'https://tsubaki.example/_next/static/chunks/main-app-8b2d.js',
    ].join('\n');
    expect(shouldReportDetachedDomError(REMOVE_CHILD, prodStack, () => 1, true)).toBe(true);
    expect(shouldReportDetachedDomError(REMOVE_CHILD, prodStack, () => 1, false)).toBe(false);
    // An extension frame still wins over a mounted player.
    expect(
      shouldReportDetachedDomError(
        REMOVE_CHILD,
        `${prodStack}\nchrome-extension://abc/content.js`,
        () => 0,
        true,
      ),
    ).toBe(false);
  });

  it('samples unknown-origin copies instead of dropping them all', () => {
    expect(shouldReportDetachedDomError(REMOVE_CHILD, 'https://example.test/app.js', () => 0.01)).toBe(
      true,
    );
    expect(shouldReportDetachedDomError(REMOVE_CHILD, 'https://example.test/app.js', () => 0.9)).toBe(
      false,
    );
  });

  it('detects a mounted player through the host attribute the players spread on', () => {
    const selectors: string[] = [];
    const doc = (hit: boolean) => ({
      querySelector: (selector: string) => {
        selectors.push(selector);
        return hit ? ({} as Element) : null;
      },
    });
    expect(hasFirstPartyPlayerMounted(doc(true))).toBe(true);
    expect(hasFirstPartyPlayerMounted(doc(false))).toBe(false);
    expect(hasFirstPartyPlayerMounted(null)).toBe(false);
    expect(selectors[0]).toBe(`[${FIRST_PARTY_PLAYER_HOST_ATTR}]`);
    // The JSX spread and the selector must name the same attribute.
    expect(Object.keys(FIRST_PARTY_PLAYER_HOST_PROPS)).toEqual([FIRST_PARTY_PLAYER_HOST_ATTR]);
  });

  it('reads filenames out of a Sentry event', () => {
    const text = stackTextFromDetachedDomHint(REMOVE_CHILD, {
      exception: {
        values: [{ stacktrace: { frames: [{ filename: 'chrome-extension://x/inject.js' }] } }],
      },
    });
    expect(text).toContain('chrome-extension://x/inject.js');
  });
});

describe('clearHost', () => {
  it('prefers replaceChildren and no-ops on null', () => {
    const calls: string[] = [];
    const host = {
      firstChild: null as { id: string } | null,
      replaceChildren() {
        calls.push('replace');
      },
      removeChild() {
        calls.push('remove');
        return this.firstChild as never;
      },
    };

    clearHost(null);
    clearHost(host as unknown as ParentNode);

    expect(calls).toEqual(['replace']);
  });

  it('falls back to a removeChild loop when replaceChildren throws, and swallows a stolen child', () => {
    const stolen = { id: 'gone' };
    let removeAttempts = 0;
    const host = {
      firstChild: stolen as { id: string } | null,
      replaceChildren() {
        throw REMOVE_CHILD;
      },
      removeChild() {
        removeAttempts += 1;
        throw REMOVE_CHILD;
      },
    };

    expect(() => clearHost(host as unknown as ParentNode)).not.toThrow();
    expect(removeAttempts).toBe(1);
  });
});
