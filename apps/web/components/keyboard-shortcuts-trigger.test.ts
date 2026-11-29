import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { isInteractiveTarget } from './keyboard-shortcuts-trigger';

describe('isInteractiveTarget', () => {
  class MockHTMLElement {
    tagName: string;
    isContentEditable: boolean;
    private _closestMap: Record<string, boolean>;

    constructor(tagName: string, closestMatch = false) {
      this.tagName = tagName.toUpperCase();
      this.isContentEditable = false;
      this._closestMap = { match: closestMatch };
    }

    closest(selector: string) {
      if (this._closestMap.match) return this;
      return null;
    }
  }

  beforeAll(() => {
    (globalThis as unknown as { HTMLElement: typeof MockHTMLElement }).HTMLElement = MockHTMLElement;
  });

  afterAll(() => {
    delete (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
  });

  it('returns false for null / undefined or non-HTMLElements', () => {
    expect(isInteractiveTarget(null)).toBe(false);
    expect(isInteractiveTarget(undefined as unknown as EventTarget)).toBe(false);
    expect(isInteractiveTarget({} as unknown as EventTarget)).toBe(false);
  });

  it('identifies standard text input elements as interactive', () => {
    const input = new MockHTMLElement('INPUT');
    const textarea = new MockHTMLElement('TEXTAREA');
    const select = new MockHTMLElement('SELECT');

    expect(isInteractiveTarget(input as unknown as EventTarget)).toBe(true);
    expect(isInteractiveTarget(textarea as unknown as EventTarget)).toBe(true);
    expect(isInteractiveTarget(select as unknown as EventTarget)).toBe(true);
  });

  it('identifies buttons and links as interactive', () => {
    const button = new MockHTMLElement('BUTTON');
    const link = new MockHTMLElement('A');

    expect(isInteractiveTarget(button as unknown as EventTarget)).toBe(true);
    expect(isInteractiveTarget(link as unknown as EventTarget)).toBe(true);
  });

  it('returns false for non-interactive elements', () => {
    const div = new MockHTMLElement('DIV', false);
    const span = new MockHTMLElement('SPAN', false);
    const p = new MockHTMLElement('P', false);

    expect(isInteractiveTarget(div as unknown as EventTarget)).toBe(false);
    expect(isInteractiveTarget(span as unknown as EventTarget)).toBe(false);
    expect(isInteractiveTarget(p as unknown as EventTarget)).toBe(false);
  });
});
