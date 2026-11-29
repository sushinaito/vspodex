import { describe, expect, it } from 'vitest';
import { defaultPaneLayout, fitPaneLayout, mapPaneKeys, measurePaneLayout, paneDropEdge, paneDropMode, paneKeys, paneSpan, parsePaneLayout, reconcilePaneLayout, resetPaneSizes, resizePane, samePaneLayout, samePaneShape, splitPane, type PaneLayout } from './multi-view-layout';

const box = (layout: PaneLayout, key: string) => measurePaneLayout(layout).tiles[key]!;
const keys = ['a', 'b', 'c', 'd'];

describe('uniform multiview splits', () => {
  it.each(['top', 'bottom'] as const)('splits only the target in a 2×2 board at the %s', edge => {
    const original = defaultPaneLayout(keys);
    const next = splitPane(original, 'd', 'a', edge);
    expect(box(next, 'b')).toEqual(box(original, 'b'));
    expect(box(next, 'c').y).toEqual(box(original, 'c').y);
    expect(box(next, 'c').height).toEqual(box(original, 'c').height);
    expect(box(next, 'a').width).toEqual(box(original, 'a').width);
    expect(box(next, 'd').width).toEqual(box(next, 'a').width);
    expect(paneKeys(next).sort()).toEqual(keys);
  });

  it('preserves the pane below the first split when splitting the first pane again', () => {
    let layout = splitPane(defaultPaneLayout(keys), 'd', 'a', 'bottom');
    const lower = box(layout, 'c');
    layout = splitPane(layout, 'b', 'a', 'top');
    expect(box(layout, 'c')).toEqual(lower);
    expect(paneKeys(layout).sort()).toEqual(keys);
    // The earlier partner remains below the new pair, instead of being evicted.
    expect(box(layout, 'd').y.fraction).toBeGreaterThan(box(layout, 'a').y.fraction);
    // A non-primary bottom-left target follows the identical split rule.
    layout = splitPane(layout, 'b', 'c', 'bottom');
    expect(box(layout, 'b').x).toEqual(box(layout, 'c').x);
    expect(box(layout, 'b').width).toEqual(box(layout, 'c').width);
    expect(box(layout, 'b').y.fraction).toBeGreaterThan(box(layout, 'c').y.fraction);
    expect(paneKeys(layout).sort()).toEqual(keys);
  });

  it.each([2,3,4,5,6,7,8,9])('retains %i unique panes inside the board through repeated splits and resizing', count => {
    const ids = Array.from({ length: count }, (_, i) => String(i));
    let layout = defaultPaneLayout(ids);
    for (let i = 0; i < count * 3; i++) {
      layout = splitPane(layout, ids[(i + 1) % count]!, ids[i % count]!, (['top', 'right', 'bottom', 'left'] as const)[i % 4]!);
      expect(paneSpan(layout, 'rows')).toBeLessThanOrEqual(4);
      expect(paneSpan(layout, 'columns')).toBeLessThanOrEqual(4);
      const branch = measurePaneLayout(layout).dividers.at(-1)!;
      layout = fitPaneLayout(resizePane(layout, branch.path, i % 2 ? -100 : 100), 1280, 624);
      expect(paneKeys(layout).sort()).toEqual(ids);
      const rects = Object.values(measurePaneLayout(layout).tiles).map(r => ({
        x: r.x.fraction * 1280 + r.x.pixels, y: r.y.fraction * 624 + r.y.pixels,
        w: r.width.fraction * 1280 + r.width.pixels, h: r.height.fraction * 624 + r.height.pixels,
      }));
      for (const r of rects) {
        expect(r.x).toBeGreaterThanOrEqual(-.001); expect(r.y).toBeGreaterThanOrEqual(-.001);
        expect(r.x + r.w).toBeLessThanOrEqual(1280.001); expect(r.y + r.h).toBeLessThanOrEqual(624.001);
        expect(r.w).toBeGreaterThan(100); expect(r.h).toBeGreaterThan(55);
        for (const other of rects.filter(o => o !== r)) {
          expect(Math.min(r.x + r.w, other.x + other.w) - Math.max(r.x, other.x) < .001
            || Math.min(r.y + r.h, other.y + other.h) - Math.max(r.y, other.y) < .001).toBe(true);
        }
      }
    }
  });

  it.each(['left', 'right'] as const)('recovers columns from a four-window vertical stack with a %s drop', edge => {
    let layout = defaultPaneLayout(keys);
    layout = splitPane(layout, 'b', 'a', 'bottom');
    layout = splitPane(layout, 'd', 'c', 'bottom');
    expect(paneSpan(layout, 'rows')).toBe(4);
    expect(paneSpan(layout, 'columns')).toBe(1);
    expect(paneDropMode(layout, 'a', edge)).toBe('split');
    layout = splitPane(layout, 'd', 'a', edge);
    expect(paneSpan(layout, 'columns')).toBe(2);
    expect(box(layout, 'd').y).toEqual(box(layout, 'a').y);
    expect(box(layout, 'd').x.fraction < box(layout, 'a').x.fraction).toBe(edge === 'left');
    expect(paneKeys(layout).sort()).toEqual(keys);
  });

  it.each(['rows', 'columns'] as const)('swaps within a full four-pane %s line without changing any geometry', axis => {
    const line = (ids: string[]): PaneLayout => ids.length === 1 ? { key: ids[0]! }
      : { axis, ratio: 1 / ids.length, first: { key: ids[0]! }, second: line(ids.slice(1)) };
    const layout = line(keys);
    for (const edge of axis === 'rows' ? ['top', 'bottom'] as const : ['left', 'right'] as const) {
      expect(paneDropMode(layout, 'b', edge)).toBe('swap');
      const next = splitPane(layout, 'd', 'b', edge);
      expect(box(next, 'd')).toEqual(box(layout, 'b'));
      expect(box(next, 'b')).toEqual(box(layout, 'd'));
      expect(box(next, 'a')).toEqual(box(layout, 'a'));
      expect(box(next, 'c')).toEqual(box(layout, 'c'));
    }
  });

  it('swaps an outside source into a full nested line and bounds selection additions and old saves', () => {
    const line: PaneLayout = { axis: 'rows', ratio: .5, first: defaultPaneLayout(['a', 'b']), second: defaultPaneLayout(['c', 'd']) };
    // Convert both pairs to rows for a nested four-window vertical line.
    if (!('key' in line.first)) line.first.axis = 'rows';
    if (!('key' in line.second)) line.second.axis = 'rows';
    const layout: PaneLayout = { axis: 'columns', ratio: .6, first: line, second: { key: 'e' } };
    const next = splitPane(layout, 'e', 'b', 'bottom');
    expect(box(next, 'e')).toEqual(box(layout, 'b'));
    expect(box(next, 'b')).toEqual(box(layout, 'e'));
    const added = reconcilePaneLayout(layout, [...keys, 'e', 'f', 'g', 'h', 'i']);
    expect(paneKeys(added)).toHaveLength(9);
    expect(paneSpan(added, 'rows')).toBeLessThanOrEqual(4);
    expect(paneSpan(added, 'columns')).toBeLessThanOrEqual(4);
    const oldSave: PaneLayout = { axis: 'rows', ratio: .5, first: line, second: { key: 'e' } };
    expect(parsePaneLayout(oldSave)).toBeNull();
    expect(reconcilePaneLayout(oldSave, [...keys, 'e'])).toEqual(defaultPaneLayout([...keys, 'e']));
  });

  it('resolves all four drop edges in both wide and tall windows', () => {
    for (const [width, height] of [[1000, 100], [100, 1000]]) {
      const rect = { left: 30, top: 50, width: width!, height: height! };
      for (const [edge, x, y] of [['top', .5, .1], ['bottom', .5, .9], ['left', .1, .5], ['right', .9, .5]] as const) {
        expect(paneDropEdge(rect.left + x * rect.width, rect.top + y * rect.height, rect)).toBe(edge);
      }
    }
  });

  it('closes removed gaps and retains other split groups on add', () => {
    const initial = splitPane(defaultPaneLayout(keys), 'd', 'a', 'top');
    const removed = reconcilePaneLayout(initial, ['a', 'b', 'c']);
    expect(paneKeys(removed).sort()).toEqual(['a','b','c']);
    expect(box(removed, 'b')).toEqual(box(initial, 'b'));
    expect(paneKeys(reconcilePaneLayout(removed, keys)).sort()).toEqual(keys);
  });

  it('bounds stored layouts and rejects duplicate, invalid, or oversized trees', () => {
    const valid = defaultPaneLayout(keys);
    expect(parsePaneLayout(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
    expect(parsePaneLayout({ axis: 'rows', ratio: .5, first: { key: 'a' }, second: { key: 'a' } })).toBeNull();
    expect(parsePaneLayout({ ...valid, ratio: Infinity })).toBeNull();
    let tooLarge: PaneLayout = { key: '0' };
    for (let i = 1; i <= 9; i++) tooLarge = { axis: 'rows', ratio: .5, first: tooLarge, second: { key: String(i) } };
    expect(parsePaneLayout(tooLarge)).toBeNull();
    expect(paneKeys(reconcilePaneLayout(valid, Array.from({ length: 12 }, (_, i) => String(i))))).toHaveLength(9);
  });
});

describe('layout comparison for reset controls', () => {
  it('treats the default board as needing neither reset', () => {
    for (const count of [2, 3, 5, 9]) {
      const layout = defaultPaneLayout(keys.concat(['e', 'f', 'g', 'h', 'i']).slice(0, count));
      expect(samePaneLayout(layout, resetPaneSizes(layout))).toBe(true);
      expect(samePaneShape(layout, defaultPaneLayout(paneKeys(layout)))).toBe(true);
    }
  });

  it('separates a resized divider from a rearranged board', () => {
    const original = defaultPaneLayout(keys);
    const resized = resizePane(original, '', .7);
    expect(samePaneShape(resized, original)).toBe(true);
    expect(samePaneLayout(resized, resetPaneSizes(resized))).toBe(false);
    const moved = splitPane(original, 'd', 'a', 'bottom');
    expect(samePaneShape(moved, original)).toBe(false);
    expect(samePaneShape(resetPaneSizes(moved), moved)).toBe(true);
    // Placement matters, not only the tree: swapped keys are a new layout.
    expect(samePaneShape(defaultPaneLayout(['b', 'a']), defaultPaneLayout(['a', 'b']))).toBe(false);
  });
});

describe('fitted default layout', () => {
  const tiles = (layout: PaneLayout, w: number, h: number) => Object.fromEntries(Object.entries(measurePaneLayout(layout).tiles)
    .map(([key, r]) => [key, { w: r.width.fraction * w + r.width.pixels, h: r.height.fraction * h + r.height.pixels }]));

  it('gives every row the same height when no board size is known', () => {
    const layout = defaultPaneLayout(['a', 'b', 'c']);
    const t = tiles(layout, 1470, 930);
    expect(t.a!.h).toBeCloseTo(t.c!.h, 5);
    expect(resetPaneSizes(layout)).toEqual(layout);
  });

  it('gives the main window the full-width row for three streams on a wide board', () => {
    const layout = defaultPaneLayout(['a', 'b', 'c'], { width: 1470, height: 930 });
    const t = tiles(layout, 1470, 930);
    expect(t.a!.w).toBeCloseTo(1470, 0);
    expect(t.b!.w).toBeCloseTo(730, 0);
    // Each pane's viewport (height minus the tile bar) is close to 16:9, so little letterbox remains.
    expect(t.b!.w / (t.b!.h - 30)).toBeCloseTo(16 / 9, 1);
  });

  it('keeps a plain 2×2 for four streams on a wide board', () => {
    const layout = defaultPaneLayout(keys, { width: 1470, height: 930 });
    expect(samePaneShape(layout, defaultPaneLayout(keys))).toBe(true);
  });

  it.each([[1470, 930], [1470, 760], [1100, 640], [760, 980]])('keeps a chat pane readable and the main window largest on %ix%i', (w, h) => {
    const layout = defaultPaneLayout(['a', 'b', 'c', 'chat:x'], { width: w, height: h, isChat: key => key.startsWith('chat:') });
    const t = tiles(layout, w, h);
    // Dividers move in 0.5% steps, so allow a few pixels under the 260px floor.
    expect(t['chat:x']!.w).toBeGreaterThanOrEqual(255);
    expect(t['chat:x']!.h - 30).toBeGreaterThanOrEqual(Math.min(400, h / 2) - 1);
    const video = (k: string) => Math.min(t[k]!.w, (t[k]!.h - 30) * 16 / 9) ** 2;
    expect(video('a')).toBeGreaterThanOrEqual(Math.max(video('b'), video('c')) * .97);
  });

  it.each([[1, 1470, 930], [5, 1470, 930], [9, 1470, 930], [3, 700, 1000], [6, 900, 1200]])('%i panes on %ix%i stay within limits', (count, w, h) => {
    const ids = Array.from({ length: count }, (_, i) => String(i));
    const layout = defaultPaneLayout(ids, { width: w, height: h });
    expect(paneKeys(layout).sort()).toEqual([...ids].sort());
    expect(paneSpan(layout, 'rows')).toBeLessThanOrEqual(4);
    expect(paneSpan(layout, 'columns')).toBeLessThanOrEqual(4);
  });
});

describe('centre drop zone', () => {
  const rect = { left: 0, top: 0, width: 600, height: 400 };
  it('swaps from the middle and splits near the edges', () => {
    expect(paneDropEdge(300, 200, rect)).toBe('center');
    expect(paneDropEdge(300, 40, rect)).toBe('top');
    expect(paneDropEdge(560, 200, rect)).toBe('right');
  });
  it('exchanges keys without changing the shape', () => {
    const layout = defaultPaneLayout(keys);
    const next = splitPane(layout, 'a', 'd', 'center');
    expect(samePaneLayout(mapPaneKeys(next, k => k === 'a' ? 'd' : k === 'd' ? 'a' : k), layout)).toBe(true);
    expect(paneDropMode(layout, 'd', 'center')).toBe('swap');
  });
});
