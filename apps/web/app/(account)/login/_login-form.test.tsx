import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  query: new URLSearchParams(),
  state: [] as unknown[],
  index: 0,
  oauth: vi.fn(),
}));
vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = mock.index++;
    if (!(index in mock.state)) mock.state[index] = initial;
    return [mock.state[index], (value: unknown) => { mock.state[index] = value; }];
  },
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => mock.query, useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/components/i18n-provider', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/supabase/client', () => ({
  createSupabaseBrowserClient: () => ({ auth: { signInWithOAuth: mock.oauth } }),
}));
import { LoginForm } from './_login-form';

type Node = ReactElement<{ children?: Node | Node[]; onClick?: () => Promise<void> }>;
function buttons(node: Node): Node[] {
  if (!node || typeof node !== 'object') return [];
  const children = [node.props?.children ?? []].flat(Infinity) as Node[];
  return [...(node.type === 'button' ? [node] : []), ...children.flatMap(buttons)];
}
function render() {
  mock.index = 0;
  return LoginForm();
}
function expectStatusAlert(html: string, message: string) {
  const alert = html.match(/<div role="alert" class="([^"]+)">([^<]+)<\/div>/);
  expect(alert?.[2]).toBe(message);
}

describe('login failure status', () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    mock.query = new URLSearchParams();
    mock.state = [];
    mock.index = 0;
    mock.oauth.mockReset();
    vi.stubGlobal('window', { location: { origin: 'http://localhost:3124' } });
  });

  it.each(['returned', 'thrown'])('shows a status alert and allows retry for a %s OAuth-start error', async (kind) => {
    const error = new Error('test-only OAuth failure');
    if (kind === 'returned') mock.oauth.mockResolvedValue({ error });
    else mock.oauth.mockRejectedValue(error);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await buttons(render() as Node)[0]!.props.onClick!();
      const html = renderToStaticMarkup(render());
      expectStatusAlert(html, 'login.error.oauthStart');
      expect(html).not.toContain('disabled=""');
      expect(mock.oauth).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });
});
