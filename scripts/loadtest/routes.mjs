// The sample mix includes historical video IDs. Select routes that exist in
// your fixture dataset with --only before interpreting status or latency.
export const ROUTES = [
  // Use canonical locale paths so measurements include page rendering.
  { name: 'home', path: '/en', weight: 30 },
  { name: 'watch-live', path: '/en/watch/youtube/cija35vQOWc', weight: 12 },
  { name: 'watch-live-2', path: '/en/watch/youtube/KqwTgJzXdn4', weight: 8 },
  { name: 'watch-scheduled', path: '/en/watch/youtube/HDTxf54WbCA', weight: 5 },
  { name: 'channels', path: '/en/channels', weight: 8 },
  { name: 'channel', path: '/en/channel/shinomiya-runa', weight: 6 },
  { name: 'channel-2', path: '/en/channel/kaga-nazuna', weight: 4 },
  // `/channel/<slug>/archive` and `/filter/upcoming` are 308s to `/streams`
  // since the unified browse page; hitting them would time the redirect.
  { name: 'streams-member', path: '/en/streams?member=nekota-tsuna', weight: 3 },
  { name: 'upcoming', path: '/en/streams/upcoming', weight: 6 },
  { name: 'clips', path: '/en/clips', weight: 4 },
  { name: 'search', path: '/en/search?q=%E9%9B%91%E8%AB%87', weight: 3 },

  // --- JSON endpoints the client polls while a page is open ---
  { name: 'api-live', path: '/api/streams/live', weight: 8 },
  { name: 'api-search', path: '/api/search?q=runa', weight: 3 },
];

/** Build a flat pick-list so route selection is O(1) per request. */
export function buildPicker(routes) {
  const bag = [];
  for (const r of routes) for (let i = 0; i < r.weight; i++) bag.push(r);
  return bag;
}
