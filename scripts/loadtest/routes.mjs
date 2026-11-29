/**
 * The route mix a real visitor session produces, weighted by how much of the
 * site's traffic each surface actually carries.
 *
 * Every entry is `force-dynamic` on the server (see `export const dynamic` in
 * the corresponding page.tsx) EXCEPT the ones flagged `cdn: true`, which are
 * the routes Vercel is allowed to serve from its edge cache. That split is the
 * whole point of the exercise: `cdn: true` rows measure edge capacity (nearly
 * free, scales to whatever Vercel's network does), `cdn: false` rows measure
 * function + Supabase capacity, which is the part that actually falls over.
 *
 * IDs here were sampled from production on 2026-08-21. Stream IDs go stale as
 * streams end — edit this file by hand when a run 404s. There is no refresh
 * script.
 */
export const ROUTES = [
  // --- Dynamic: every hit is a function invocation + DB read path ---
  { name: 'home', path: '/', weight: 30, cdn: false },
  { name: 'watch-live', path: '/watch/youtube/cija35vQOWc', weight: 12, cdn: false },
  { name: 'watch-live-2', path: '/watch/youtube/KqwTgJzXdn4', weight: 8, cdn: false },
  { name: 'watch-scheduled', path: '/watch/youtube/HDTxf54WbCA', weight: 5, cdn: false },
  { name: 'channels', path: '/channels', weight: 8, cdn: false },
  { name: 'channel', path: '/channel/shinomiya-runa', weight: 6, cdn: false },
  { name: 'channel-2', path: '/channel/kaga-nazuna', weight: 4, cdn: false },
  // `/channel/<slug>/archive` and `/filter/upcoming` are 308s to `/streams`
  // since the unified browse page; hitting them would time the redirect.
  { name: 'streams-member', path: '/streams?member=nekota-tsuna', weight: 3, cdn: false },
  { name: 'upcoming', path: '/streams/upcoming', weight: 6, cdn: false },
  { name: 'clips', path: '/clips', weight: 4, cdn: false },
  { name: 'search', path: '/search?q=%E9%9B%91%E8%AB%87', weight: 3, cdn: false },

  // --- JSON endpoints the client polls while a page is open ---
  { name: 'api-live', path: '/api/streams/live', weight: 8, cdn: false },
  { name: 'api-search', path: '/api/search?q=runa', weight: 3, cdn: false },
];

/** Build a flat pick-list so route selection is O(1) per request. */
export function buildPicker(routes) {
  const bag = [];
  for (const r of routes) for (let i = 0; i < r.weight; i++) bag.push(r);
  return bag;
}
