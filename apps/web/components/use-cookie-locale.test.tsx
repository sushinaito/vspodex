// @vitest-environment jsdom
import { act, createContext, useContext, useEffect, useInsertionEffect, useState, type ReactNode } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

// Stand-in for the App Router with Next 16's ordering: the new pathname is
// published through React context during render, and window.history is only
// updated afterwards, in an insertion effect during commit (HistoryUpdater).
const PathnameContext = createContext('/');
vi.mock('next/navigation', () => ({ usePathname: () => useContext(PathnameContext) }));

let navigate: (path: string) => void = () => {};

function Router({ initial, children }: { initial: string; children: ReactNode }) {
  const [path, setPath] = useState(initial);
  useEffect(() => {
    navigate = setPath;
  }, []);
  useInsertionEffect(() => {
    if (window.location.pathname !== path) window.history.pushState(null, '', path);
  }, [path]);
  return <PathnameContext.Provider value={path}>{children}</PathnameContext.Provider>;
}

const { useCookieLocale } = await import('./use-cookie-locale');

function Probe() {
  return <span>{useCookieLocale()}</span>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
  document.cookie = 'ts-locale=; Max-Age=0; Path=/';
});

async function mount(path: string) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.history.replaceState(null, '', path);
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(<Router initial={path}><Probe /></Router>));
  return { host, root };
}

// The persistent music player sits above [locale] and reads this hook. On a
// cookie-free explicit-locale page it must follow the URL (review of #1296).
it('hydrates with the server default, then follows a cookie-free explicit-locale URL', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.history.replaceState(null, '', '/en/updates');
  const app = <Router initial="/en/updates"><Probe /></Router>;
  const host = document.createElement('div');
  host.innerHTML = renderToString(app);
  expect(host.textContent).toBe('zh-Hant'); // server snapshot: matches root layout markup
  let root!: ReturnType<typeof hydrateRoot>;
  await act(async () => { root = hydrateRoot(host, app); });
  expect(host.textContent).toBe('en');
  await act(async () => root.unmount());
});

it('keeps a saved cookie over the URL', async () => {
  document.cookie = 'ts-locale=ja; Path=/';
  const { host, root } = await mount('/en/updates');
  expect(host.textContent).toBe('ja');
  await act(async () => root.unmount());
});

// Review rounds 2–3: PersistentChrome stays mounted across navigations, so the
// same consumer must settle on the new locale — using the router's pathname,
// because browser history is still the old URL while the new route renders.
it('re-reads for a retained consumer when navigation gives the page its first locale cookie', async () => {
  const { host, root } = await mount('/ja/updates');
  expect(host.textContent).toBe('ja');
  // Sidebar link to unprefixed /updates: middleware negotiates en and stamps it.
  await act(async () => {
    document.cookie = 'ts-locale=en; Path=/';
    navigate('/updates');
  });
  expect(host.textContent).toBe('en');
  await act(async () => root.unmount());
});

it('follows cookie-free explicit-locale navigation although history updates after render', async () => {
  const { host, root } = await mount('/ja/updates');
  expect(host.textContent).toBe('ja');
  await act(async () => navigate('/en/updates'));
  expect(window.location.pathname).toBe('/en/updates');
  expect(host.textContent).toBe('en');
  await act(async () => navigate('/zh-Hans/streams/live'));
  expect(host.textContent).toBe('zh-Hans');
  await act(async () => root.unmount());
});
