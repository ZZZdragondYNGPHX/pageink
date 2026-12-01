import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scribbleHits, scribbleRegion } from '../src/scribble';
import { normalizePreferences } from '../src/preferences';
import type { Element } from '../src/model';
import type { ScenePoint } from '../src/geometry';
const zigzag = Array.from({ length: 61 }, (_, i) => {
  const run = Math.floor(i / 10), t = i % 10 / 10;
  return [(run % 2 ? 1 - t : t) * 120, i * .6] as ScenePoint;
});
const ink = (points: ScenePoint[], extra = {}) => ({ id: 'ink', type: 'freedraw', x: 0, y: 0, angle: 0, points, ...extra }) as unknown as Extract<Element, { type: 'freedraw' }>;

test('deliberate repeated scribbles recognise at different angles and zoom levels', () => {
  for (const angle of [0, .4, Math.PI / 4, Math.PI / 2, Math.PI]) for (const zoom of [.5, 1, 2]) {
    const points = zigzag.map(([x, y]) => [(x * Math.cos(angle) - y * Math.sin(angle)) / zoom, (x * Math.sin(angle) + y * Math.cos(angle)) / zoom] as ScenePoint);
    assert.ok(scribbleRegion(points, zoom, 900));
  }
});
test('five or more complete sweeps recognise without changing raw points', () => {
  const gestures: ScenePoint[][] = [
    zigzag.slice(0, 51),
    [[0, 0], [120, 4], [0, 8], [120, 12], [0, 16], [120, 20]],
    [[0, 0], [40, 4], [0, 8], [40, 12], [0, 16], [40, 20]],
  ];
  for (const gesture of gestures) for (const angle of [0, .4, Math.PI / 4, Math.PI / 2]) for (const zoom of [.5, 1, 2]) {
    const points = gesture.map(([x, y]) => [(x * Math.cos(angle) - y * Math.sin(angle)) / zoom, (x * Math.sin(angle) + y * Math.cos(angle)) / zoom] as ScenePoint);
    const original = structuredClone(points);
    assert.ok(scribbleRegion(points, zoom, 300));
    assert.deepEqual(points, original);
  }
});
test('narrow M/W letters and four sweeps remain ink even with dense samples', () => {
  const gestures: ScenePoint[][] = [
    ...[12, 16, 20, 24].map(w => [[0, 40], [0, 0], [w / 2, 40], [w, 0], [w, 40]] as ScenePoint[]),
    ...[16, 24].map(w => [[0, 0], [0, 40], [w / 2, 0], [w, 40], [w, 0]] as ScenePoint[]),
    [[0, 0], [120, 4], [0, 8], [120, 12], [0, 16]],
    zigzag.slice(0, 41),
  ];
  for (const gesture of gestures) {
    const dense = gesture.flatMap((p, i) => i === 0 ? [p] : Array.from({ length: 10 }, (_, j) => {
      const a = gesture[i - 1], t = (j + 1) / 10;
      return [a[0] + (p[0] - a[0]) * t, a[1] + (p[1] - a[1]) * t] as ScenePoint;
    }));
    for (const points of [gesture, dense]) {
      const original = structuredClone(points);
      assert.equal(scribbleRegion(points, 1, 300), null);
      assert.deepEqual(points, original);
    }
  }
});
test('screen size bounds use the principal span at every angle and zoom', () => {
  // Paired equal heights keep the principal axis horizontal before rotation.
  for (const span of [21.99, 22.01, 899.99, 900.01]) {
    const gesture: ScenePoint[] = [-4, -4, 0, 0, 4, 4].map((y, i) => [(i % 2 ? 1 : -1) * span / 2, y]);
    for (const angle of [0, Math.PI / 4, Math.PI / 2]) for (const zoom of [.5, 1, 2]) {
      const points = gesture.map(([x, y]) => [(x * Math.cos(angle) - y * Math.sin(angle)) / zoom, (x * Math.sin(angle) + y * Math.cos(angle)) / zoom] as ScenePoint);
      assert.equal(scribbleRegion(points, zoom, 300) !== null, span >= 22 && span <= 900);
    }
  }
});
test('two reversals, small gestures and out-of-range durations remain ink', () => {
  for (const points of [zigzag.slice(0, 31), [[0, 0], [120, 2], [0, 4], [120, 6]],
    [[0, 0], [21, 2], [0, 4], [21, 6], [0, 8]] ] as ScenePoint[][]) {
    const original = structuredClone(points);
    assert.equal(scribbleRegion(points, 1, 300), null);
    assert.deepEqual(points, original);
  }
  for (const elapsed of [0, 79, 2201, 3500]) assert.equal(scribbleRegion(zigzag, 1, elapsed), null);
  for (const elapsed of [80, 2200]) assert.ok(scribbleRegion(zigzag, 1, elapsed));
});
test('ordinary letters, circles, underlines, slow hatching and short zigzags remain ink', () => {
  assert.equal(scribbleRegion(zigzag, 1, 4000), null);
  for (const points of [
    [[0, 0], [120, 2], [0, 4]], // Only one reversal.
    [[0, 40], [20, 0], [40, 40], [60, 0], [80, 40]], // M/W letter.
    [[0, 0], [40, 0], [80, 0], [0, 40], [80, 40]], // Z letter.
    [[0, 40], [0, 0], [20, 40], [40, 0], [40, 40]], // M letter.
    [[0, 0], [20, 40], [40, 0], [60, 40], [80, 0]], // W letter.
    [[0, 0], [40, 40], [0, 40], [40, 0], [0, 0], [40, 40]], // Squarish, low axial ratio.
    [[0, 0], [40, 0], [10, 15], [35, 15], [5, 30]], // Joined CJK bends.
    [[0, 0], [120, .5], [0, 1], [120, 1.5]], // Degenerate envelope.
  ] as ScenePoint[][]) assert.equal(scribbleRegion(points, 1, 300), null);
  assert.equal(scribbleRegion(zigzag.slice(0, 25), 1, 300), null);
  assert.equal(scribbleRegion(Array.from({ length: 61 }, (_, i) => [i * 2, 0]), 1, 500), null);
  assert.equal(scribbleRegion(Array.from({ length: 121 }, (_, i) => [50 * Math.cos(i / 120 * Math.PI * 8), 50 * Math.sin(i / 120 * Math.PI * 8)]), 1, 1200), null);
  assert.equal(scribbleRegion(zigzag.map(([x, y]) => [x / 20, y / 20]), 1, 900), null);
});
test('only covered handwriting is erased, preserving objects, locked ink and crossing long lines', () => {
  const region = [[0, 0], [100, 0], [100, 50], [0, 50]] as ScenePoint[];
  const inside = ink([[10, 10], [80, 40]]);
  assert.equal(scribbleHits(inside, region), true);
  assert.equal(scribbleHits(ink([[-500, 25], [500, 25]]), region), false);
  assert.equal(scribbleHits(ink([[-100, 25], [150, 25]]), region), false);
  assert.equal(scribbleHits(ink([[-10, 25], [110, 25]]), region), true);
  assert.equal(scribbleHits(ink([[10, 10]], { locked: true }), region), false);
  assert.equal(scribbleHits({ ...inside, type: 'image' } as unknown as Element, region), false);
  assert.equal(scribbleHits({ ...inside, x: 200 } as Element, region), false);
  assert.equal(scribbleHits(ink([[10, 10]], { isDeleted: true }), region), false);
  assert.deepEqual(inside.points, [[10, 10], [80, 40]]);
});
test('older writing preferences receive scribble default and explicit opt-out persists', () => {
  assert.equal(normalizePreferences({ pen: { pressure: true } }).pen.scribble, true);
  assert.equal(normalizePreferences({ pen: { scribble: false } }).pen.scribble, false);
});
test('CJK scribbles hit whole handwriting and highlighter lines without splitting crossing strokes', () => {
  // Five brisk sweeps cover a single CJK character with a clear dominant axis.
  const cjkScribble: ScenePoint[] = [
    [0, 0], [40, 5], [0, 10], [40, 15], [0, 20], [40, 25],
  ];
  const region = scribbleRegion(cjkScribble, 1, 450);
  assert.ok(region && region.length >= 3);

  const boxRegion: readonly ScenePoint[] = [[0, 0], [100, 0], [100, 50], [0, 50]];
  // A continuous character has tips outside the region, but most of its length is covered.
  const character = ink([[-8, 10], [90, 10], [90, 40], [10, 40], [10, -8]], {
    pressures: [.2, .4, .6, .8, .3], customData: { inkRawPoints: [[-8, 10], [90, 10]] },
  });
  const original = structuredClone(character);
  assert.equal(scribbleHits(character, boxRegion), true);
  assert.deepEqual(character, original);

  const highlighter = { ...ink([[-10, 25], [110, 25]]), type: 'line', customData: { inkKind: 'highlighter' } } as unknown as Element;
  assert.equal(scribbleHits(highlighter, boxRegion), true);
  assert.equal(scribbleHits({ ...highlighter, locked: true }, boxRegion), false);
  assert.equal(scribbleHits({ ...highlighter, customData: { inkKind: 'pen' } }, boxRegion), false);

  const crossing = ink([[-200, 25], [300, 25]], { simulatePressure: false, pressures: [.2, .8] });
  const crossingOriginal = structuredClone(crossing);
  assert.equal(scribbleHits(crossing, boxRegion), false);
  assert.deepEqual(crossing, crossingOriginal);
  assert.equal(scribbleHits(ink([[0, 25], [1000, 25]]), [[250, 0], [750, 0], [750, 50], [250, 50]]), false);
  assert.equal(scribbleHits({ ...character, locked: true }, boxRegion), false);
  assert.equal(scribbleHits({ ...character, type: 'rectangle' } as unknown as Element, boxRegion), false);
  assert.equal(scribbleHits(character, [[0, 0], [100, 0]]), false);
  assert.equal(scribbleHits(ink([[10, 10]]), boxRegion), true);
  assert.equal(scribbleHits(ink([[10, 10], [80, 40]], { x: 200, angle: Math.PI / 2 }), boxRegion), false);
  assert.equal(scribbleHits(ink([[10, 10], [80, 40]], { angle: Math.PI / 2 }), boxRegion), true);
});
