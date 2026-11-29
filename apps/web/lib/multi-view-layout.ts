import { SECONDARY_LIMIT } from './multi-view';

/** Leaves identify existing players. Branches divide a region, never move DOM nodes. */
export type PaneLayout = { key: string } | {
  axis: 'columns' | 'rows'; ratio: number; first: PaneLayout; second: PaneLayout;
};
export type SplitEdge = 'top' | 'bottom' | 'left' | 'right';
/** Where a dragged window lands: an edge splits the target, the centre swaps. */
export type PaneDropZone = SplitEdge | 'center';
/** The central box (this fraction from every edge) is the swap zone. */
const CENTER_ZONE = .25;
export const MAX_PANES_PER_LINE = 4;
export const PANE_GAP = 10;
export const clampRatio = (ratio: number) => Math.max(.12, Math.min(.88, ratio));
export const paneKeys = (node: PaneLayout): string[] => 'key' in node
  ? [node.key] : [...paneKeys(node.first), ...paneKeys(node.second)];

/** Equal tracks along the split axis. Counting keys instead gave a two-tile
 * row twice the height of a one-tile row, letterboxing both. */
const evenRatio = (first: PaneLayout, second: PaneLayout, axis: 'columns' | 'rows') =>
  paneSpan(first, axis) / (paneSpan(first, axis) + paneSpan(second, axis));

const group = (nodes: PaneLayout[], axis: 'columns' | 'rows'): PaneLayout => {
  if (nodes.length === 1) return nodes[0]!;
  const first = nodes[0]!;
  const second = group(nodes.slice(1), axis);
  return { axis, ratio: evenRatio(first, second, axis), first, second };
};

/** Board pixels plus what each pane spends outside its video. */
export type PaneBox = {
  width: number; height: number;
  /** Height of the tile bar rendered below every pane's viewport. */
  barHeight?: number;
  /** Chat panes fill any shape, so they are not scored as 16:9 video. */
  isChat?: (key: string) => boolean;
  /** The main window, kept at least as large as any other stream. Defaults to the first pane. */
  main?: string;
};
export const PANE_BAR_HEIGHT = 30;
const CHAT_USEFUL_WIDTH = 360;
const CHAT_WEIGHT = .5;
const CHAT_MIN_WIDTH = 260;
const CHAT_MIN_HEIGHT = 400;
const usableBox = (box?: PaneBox | null): box is PaneBox => !!box && box.width > 0 && box.height > 0;

/** Split `count` into `lines` balanced groups, smaller groups first, so the
 * main window (first key) lands in the line with the most room. */
function balanced(count: number, lines: number): number[] {
  const base = Math.floor(count / lines), extra = count % lines;
  return Array.from({ length: lines }, (_, i) => base + (i >= lines - extra ? 1 : 0));
}

function gridShape(keys: readonly string[], lines: number, axis: 'columns' | 'rows'): PaneLayout | null {
  const sizes = balanced(keys.length, lines);
  if (sizes.some(size => size < 1 || size > MAX_PANES_PER_LINE)) return null;
  const cross = axis === 'rows' ? 'columns' : 'rows';
  let at = 0;
  return group(sizes.map(size => group(keys.slice(at, at += size).map(key => ({ key })), cross)), axis);
}

/** The Holodex-style arrangement: the main window large, the rest beside or below it. */
function heroShape(keys: readonly string[], axis: 'columns' | 'rows'): PaneLayout | null {
  const rest = keys.slice(1);
  if (rest.length < 2 || rest.length > MAX_PANES_PER_LINE) return null;
  const cross = axis === 'columns' ? 'rows' : 'columns';
  return { axis, ratio: .5, first: { key: keys[0]! }, second: group(rest.map(key => ({ key })), cross) };
}

/** Visible content area of one pane; video letterboxes to 16:9 inside it. */
function paneScore(key: string, width: number, height: number, box: PaneBox): number {
  const viewport = height - (box.barHeight ?? PANE_BAR_HEIGHT);
  // Square root rewards total area while refusing to starve a small pane.
  // A chat pane is worth less than video and gains nothing past a readable
  // width, so it never takes space the streams could use. Below a readable
  // size it is penalized per missing pixel, which steers the search back.
  if (box.isChat?.(key)) {
    const shortfall = Math.max(0, CHAT_MIN_WIDTH - width)
      + Math.max(0, Math.min(CHAT_MIN_HEIGHT, box.height * .5) - viewport);
    return CHAT_WEIGHT * Math.sqrt(Math.max(0, Math.min(width, CHAT_USEFUL_WIDTH) * viewport)) - shortfall * 5;
  }
  if (width <= 0 || viewport <= 0) return 0;
  return Math.sqrt(videoArea(width, viewport));
}

const videoArea = (width: number, viewport: number) => viewport <= 0 ? 0
  : Math.min(width, viewport * 16 / 9) * Math.min(viewport, width * 9 / 16);

function paneSizes(node: PaneLayout, width: number, height: number, out: [string, number, number][] = []) {
  if ('key' in node) { out.push([node.key, width, height]); return out; }
  const columns = node.axis === 'columns';
  const available = Math.max(0, (columns ? width : height) - PANE_GAP);
  const first = available * node.ratio, second = available - first;
  paneSizes(node.first, columns ? first : width, columns ? height : first, out);
  paneSizes(node.second, columns ? second : width, columns ? height : second, out);
  return out;
}

function layoutScore(layout: PaneLayout, box: PaneBox): number {
  const panes = paneSizes(layout, box.width, box.height);
  const bar = box.barHeight ?? PANE_BAR_HEIGHT;
  let score = 0, main = 0, largestOther = 0;
  const mainKey = box.main ?? panes[0]![0];
  for (const [key, width, height] of panes) {
    score += paneScore(key, width, height, box);
    if (box.isChat?.(key)) continue;
    const area = videoArea(width, height - bar);
    if (key === mainKey) main = area; else largestOther = Math.max(largestOther, area);
  }
  // The main window is the one the viewer chose to watch; never shrink it
  // below another stream just to fill the board.
  return main && main < largestOther * .97 ? score * .5 : score;
}

const branchPaths = (node: PaneLayout, path = ''): string[] => 'key' in node ? []
  : [path, ...branchPaths(node.first, path + 'a'), ...branchPaths(node.second, path + 'b')];

/** Coordinate search over every divider, keeping the tree shape. Nine panes
 * have at most eight dividers, so this is a few thousand arithmetic scores. */
function fitRatios(layout: PaneLayout, box: PaneBox): { layout: PaneLayout; score: number } {
  let best = layout, bestScore = layoutScore(layout, box);
  const paths = branchPaths(layout);
  for (const step of [.02, .02, .005]) {
    for (const path of paths) {
      const center = step < .02 ? ratioAt(best, path) : .5;
      const span = step < .02 ? .03 : .38;
      for (let ratio = center - span; ratio <= center + span + 1e-9; ratio += step) {
        const next = resizePane(best, path, ratio);
        const score = layoutScore(next, box);
        if (score > bestScore + 1e-6) { best = next; bestScore = score; }
      }
    }
  }
  return { layout: best, score: bestScore };
}

function ratioAt(node: PaneLayout, path: string): number {
  if ('key' in node) return .5;
  return path ? ratioAt(path[0] === 'a' ? node.first : node.second, path.slice(1)) : node.ratio;
}

/** Candidate arrangements for a board, all within the per-line limit. */
function paneShapes(keys: readonly string[], box: PaneBox): PaneLayout[] {
  const shapes: (PaneLayout | null)[] = [];
  for (let lines = 1; lines <= Math.min(keys.length, MAX_PANES_PER_LINE); lines++) {
    shapes.push(gridShape(keys, lines, 'rows'), gridShape(keys, lines, 'columns'));
  }
  shapes.push(heroShape(keys, 'columns'), heroShape(keys, 'rows'));
  // Chat panes want a narrow full-height strip beside the videos.
  const chats = keys.filter(key => box.isChat?.(key));
  const videos = keys.filter(key => !box.isChat?.(key));
  if (chats.length && videos.length && chats.length <= MAX_PANES_PER_LINE) {
    const chatColumn = group(chats.map(key => ({ key })), 'rows');
    for (const inner of paneShapes(videos, box)) {
      shapes.push({ axis: 'columns', ratio: .75, first: inner, second: chatColumn });
    }
  }
  return shapes.filter((shape): shape is PaneLayout => !!shape && withinLineLimit(shape));
}

/**
 * Default arrangement. With the board size known, pick the shape and divider
 * positions that show the most video (for three streams on a wide board
 * that is one large pane beside two stacked ones); otherwise a balanced grid.
 */
export function defaultPaneLayout(keys: readonly string[], box?: PaneBox | null): PaneLayout {
  const bounded = [...new Set(keys)].slice(0, SECONDARY_LIMIT + 1);
  if (!bounded.length) throw new Error('A multiview layout needs a window');
  const grid = gridShape(bounded, Math.ceil(bounded.length / Math.ceil(Math.sqrt(bounded.length))), 'rows')!;
  if (!usableBox(box) || bounded.length === 1) return grid;
  let best = fitRatios(grid, box);
  for (const shape of paneShapes(bounded, box)) {
    const fitted = fitRatios(shape, box);
    // Ties keep the plain grid, so near-equal boards do not flip shape.
    if (fitted.score > best.score * 1.01) best = fitted;
  }
  return best.layout;
}

function prune(node: PaneLayout, keep: ReadonlySet<string>): PaneLayout | null {
  if ('key' in node) return keep.has(node.key) ? node : null;
  const first = prune(node.first, keep), second = prune(node.second, keep);
  return first && second ? { ...node, first, second } : first ?? second;
}

function replace(node: PaneLayout, key: string, replacement: PaneLayout): PaneLayout {
  return 'key' in node ? node.key === key ? replacement : node
    : { ...node, first: replace(node.first, key, replacement), second: replace(node.second, key, replacement) };
}

/** Maximum tracks needed on an axis, including nested and spanning panes.
 * This bound also holds after resizing, even when neighboring dividers align differently. */
export const paneSpan = (node: PaneLayout, axis: 'columns' | 'rows'): number => 'key' in node ? 1
  : node.axis === axis ? paneSpan(node.first, axis) + paneSpan(node.second, axis)
    : Math.max(paneSpan(node.first, axis), paneSpan(node.second, axis));
const withinLineLimit = (layout: PaneLayout) => paneSpan(layout, 'columns') <= MAX_PANES_PER_LINE
  && paneSpan(layout, 'rows') <= MAX_PANES_PER_LINE;

/** The middle of a pane swaps; elsewhere the nearest edge (by relative
 * distance, so very wide or short panes still split on all four sides). */
export function paneDropEdge(x: number, y: number, rect: { left: number; top: number; width: number; height: number }): PaneDropZone {
  const rx = (x - rect.left) / Math.max(1, rect.width), ry = (y - rect.top) / Math.max(1, rect.height);
  const edges: [SplitEdge, number][] = [['top', ry], ['bottom', 1 - ry], ['left', rx], ['right', 1 - rx]];
  const nearest = edges.reduce((best, edge) => edge[1] < best[1] ? edge : best);
  return nearest[1] > CENTER_ZONE ? 'center' : nearest[0];
}

function splitLeaf(source: string, target: string, edge: SplitEdge): PaneLayout {
  const before = edge === 'top' || edge === 'left';
  return { axis: edge === 'top' || edge === 'bottom' ? 'rows' : 'columns', ratio: .5,
    first: { key: before ? source : target }, second: { key: before ? target : source } };
}

/** Test before removing the source: a full four-pane line rearranges by swapping. */
export function paneDropMode(layout: PaneLayout, target: string, edge: PaneDropZone): 'split' | 'swap' {
  if (edge === 'center') return 'swap';
  return withinLineLimit(replace(layout, target, splitLeaf(target, target, edge))) ? 'split' : 'swap';
}

/** Close the source gap and split the destination, or exchange positions
 * when dropped in the centre or at the line cap. */
export function splitPane(layout: PaneLayout, source: string, target: string, edge: PaneDropZone): PaneLayout {
  const keys = paneKeys(layout);
  if (source === target || !keys.includes(source) || !keys.includes(target)) return layout;
  if (paneDropMode(layout, target, edge) === 'swap') {
    return mapPaneKeys(layout, key => key === source ? target : key === target ? source : key);
  }
  const remaining = prune(layout, new Set(keys.filter(key => key !== source)))!;
  return replace(remaining, target, splitLeaf(source, target, edge as SplitEdge));
}

export function mapPaneKeys(layout: PaneLayout, map: (key: string) => string): PaneLayout {
  return 'key' in layout ? { key: map(layout.key) }
    : { ...layout, first: mapPaneKeys(layout.first, map), second: mapPaneKeys(layout.second, map) };
}

export function resizePane(layout: PaneLayout, path: string, ratio: number): PaneLayout {
  if ('key' in layout) return layout;
  if (!path) return { ...layout, ratio: clampRatio(ratio) };
  return path[0] === 'a' ? { ...layout, first: resizePane(layout.first, path.slice(1), ratio) }
    : { ...layout, second: resizePane(layout.second, path.slice(1), ratio) };
}

/** Same split tree and window placement, ignoring divider positions. */
export function samePaneShape(a: PaneLayout, b: PaneLayout): boolean {
  if ('key' in a || 'key' in b) return 'key' in a && 'key' in b && a.key === b.key;
  return a.axis === b.axis && samePaneShape(a.first, b.first) && samePaneShape(a.second, b.second);
}

/** Same tree and divider positions, within a rounding tolerance. */
export function samePaneLayout(a: PaneLayout, b: PaneLayout): boolean {
  if ('key' in a || 'key' in b) return samePaneShape(a, b);
  return a.axis === b.axis && Math.abs(a.ratio - b.ratio) < .005
    && samePaneLayout(a.first, b.first) && samePaneLayout(a.second, b.second);
}

/** Keep the shape; with the board size known, size dividers to fit the video. */
export function resetPaneSizes(layout: PaneLayout, box?: PaneBox | null): PaneLayout {
  if (usableBox(box)) return fitRatios(evenPaneSizes(layout), box).layout;
  return evenPaneSizes(layout);
}

function evenPaneSizes(layout: PaneLayout): PaneLayout {
  if ('key' in layout) return layout;
  return { ...layout, ratio: evenRatio(layout.first, layout.second, layout.axis),
    first: evenPaneSizes(layout.first), second: evenPaneSizes(layout.second) };
}

/** Keep nested panes usable even after repeated splits or a smaller viewport. */
export function fitPaneLayout(layout: PaneLayout, width: number, height: number): PaneLayout {
  if (!width || !height) return layout;
  const cols = paneSpan(layout, 'columns'), rows = paneSpan(layout, 'rows');
  const minWidth = Math.min(120, Math.max(1, (width - PANE_GAP * (cols - 1)) / cols));
  const minHeight = Math.min(72, Math.max(1, (height - PANE_GAP * (rows - 1)) / rows));
  const minimum = (node: PaneLayout, axis: 'columns' | 'rows') => {
    const count = paneSpan(node, axis);
    return count * (axis === 'columns' ? minWidth : minHeight) + PANE_GAP * (count - 1);
  };
  function fit(node: PaneLayout, w: number, h: number): PaneLayout {
    if ('key' in node) return node;
    const vertical = node.axis === 'columns';
    const available = Math.max(1, (vertical ? w : h) - PANE_GAP);
    const low = minimum(node.first, node.axis) / available;
    const high = 1 - minimum(node.second, node.axis) / available;
    const ratio = Math.max(low, Math.min(high, node.ratio));
    const firstSize = available * ratio, secondSize = available - firstSize;
    return { ...node, ratio, first: fit(node.first, vertical ? firstSize : w, vertical ? h : firstSize),
      second: fit(node.second, vertical ? secondSize : w, vertical ? h : secondSize) };
  }
  return fit(layout, width, height);
}

// Each dimension is an affine CSS length: fraction of the board plus a pixel
// offset. This keeps nested ten-pixel gutters exact without a ResizeObserver.
type Length = { fraction: number; pixels: number };
export type PaneRect = { x: Length; y: Length; width: Length; height: Length };
const length = (fraction: number, pixels = 0): Length => ({ fraction, pixels });
const add = (a: Length, b: Length): Length => length(a.fraction + b.fraction, a.pixels + b.pixels);
const scale = (a: Length, ratio: number): Length => length(a.fraction * ratio, a.pixels * ratio);
const cssLength = (n: Length) => `calc(${n.fraction * 100}% + ${n.pixels}px)`;
export const paneStyle = (r: PaneRect) => ({ left: cssLength(r.x), top: cssLength(r.y), width: cssLength(r.width), height: cssLength(r.height) });
export type PaneDivider = { path: string; axis: 'columns' | 'rows'; ratio: number; rect: PaneRect };

export function measurePaneLayout(layout: PaneLayout, gap = PANE_GAP) {
  const tiles: Record<string, PaneRect> = {};
  const dividers: PaneDivider[] = [];
  function walk(node: PaneLayout, rect: PaneRect, path: string) {
    if ('key' in node) { tiles[node.key] = rect; return; }
    dividers.push({ path, axis: node.axis, ratio: node.ratio, rect });
    const start = node.axis === 'columns' ? 'x' : 'y';
    const size = node.axis === 'columns' ? 'width' : 'height';
    const available = add(rect[size], length(0, -gap));
    const firstSize = scale(available, node.ratio);
    walk(node.first, { ...rect, [size]: firstSize }, path + 'a');
    walk(node.second, { ...rect, [start]: add(rect[start], add(firstSize, length(0, gap))),
      [size]: scale(available, 1 - node.ratio) }, path + 'b');
  }
  walk(layout, { x: length(0), y: length(0), width: length(1), height: length(1) }, '');
  return { tiles, dividers };
}

/** Selection changes preserve existing splits; new panes divide the largest region. */
export function reconcilePaneLayout(layout: PaneLayout | null | undefined, keys: readonly string[], box?: PaneBox | null): PaneLayout {
  const bounded = [...new Set(keys)].slice(0, SECONDARY_LIMIT + 1);
  if (!layout) return defaultPaneLayout(bounded, box);
  let next = prune(layout, new Set(bounded));
  if (!next || !withinLineLimit(next)) return defaultPaneLayout(bounded, box);
  const existing = new Set(paneKeys(next));
  for (const key of bounded.filter(key => !existing.has(key))) {
    const regions = Object.entries(measurePaneLayout(next).tiles)
      .sort((a, b) => b[1].width.fraction * b[1].height.fraction - a[1].width.fraction * a[1].height.fraction);
    let inserted: PaneLayout | null = null;
    for (const [target, rect] of regions) {
      const edges: SplitEdge[] = rect.width.fraction >= rect.height.fraction ? ['right', 'bottom'] : ['bottom', 'right'];
      for (const edge of edges) {
        if (paneDropMode(next, target, edge) === 'split') {
          inserted = replace(next, target, splitLeaf(key, target, edge));
          break;
        }
      }
      if (inserted) break;
    }
    next = inserted ?? defaultPaneLayout([...paneKeys(next), key], box);
  }
  return next;
}

/** Saved storage is untrusted and must stay within the same nine-window budget. */
export function parsePaneLayout(value: unknown): PaneLayout | null {
  const seen = new Set<string>();
  function parse(raw: unknown, depth: number): PaneLayout | null {
    if (!raw || typeof raw !== 'object' || depth > SECONDARY_LIMIT) return null;
    if ('key' in raw) {
      if (typeof raw.key !== 'string' || !raw.key || raw.key.length > 200 || seen.has(raw.key) || seen.size > SECONDARY_LIMIT) return null;
      seen.add(raw.key); return { key: raw.key };
    }
    if (!('axis' in raw) || (raw.axis !== 'rows' && raw.axis !== 'columns') || !('ratio' in raw)
      || typeof raw.ratio !== 'number' || !Number.isFinite(raw.ratio) || raw.ratio <= 0 || raw.ratio >= 1
      || !('first' in raw) || !('second' in raw)) return null;
    const first = parse(raw.first, depth + 1), second = parse(raw.second, depth + 1);
    return first && second ? { axis: raw.axis, ratio: raw.ratio, first, second } : null;
  }
  const parsed = parse(value, 0);
  return parsed && withinLineLimit(parsed) ? parsed : null;
}
