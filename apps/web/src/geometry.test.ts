import { describe, it, expect } from 'vitest';
import {
  clipToShape,
  drawOrder,
  frameMembers,
  handleAt,
  hitTest,
  resizeRect,
  route,
  toScreen,
  toWorld,
  wrapText,
  zoomAt,
  type Obj,
  onScreen,
  visibleRect,
} from './geometry.js';

const o = (p: Partial<Obj> & { id: string }): Obj => ({
  type: 'rect',
  x: 0,
  y: 0,
  w: 100,
  h: 100,
  text: '',
  z: 1,
  ...p,
});

describe('viewport', () => {
  it('round-trips screen/world', () => {
    const v = { x: 30, y: -20, k: 2 };
    const s = toScreen(v, 10, 15);
    expect(toWorld(v, s.x, s.y)).toEqual({ x: 10, y: 15 });
  });
  it('zoom keeps the point under the cursor fixed and clamps', () => {
    const v = { x: 0, y: 0, k: 1 };
    const z = zoomAt(v, 200, 100, 2);
    expect(toWorld(z, 200, 100)).toEqual(toWorld(v, 200, 100));
    expect(zoomAt(v, 0, 0, 1000).k).toBe(4);
    expect(zoomAt(v, 0, 0, 0.0001).k).toBe(0.1);
  });
});

describe('hit testing', () => {
  it('picks the topmost, honours ellipse shape, lets clicks through frame interiors', () => {
    const objs = drawOrder([
      o({ id: 'frame', type: 'frame', w: 400, h: 400, z: 1 }),
      o({ id: 'a', z: 1, x: 100, y: 100 }),
      o({ id: 'b', z: 2, x: 150, y: 150 }),
      o({ id: 'e', type: 'ellipse', z: 3, x: 300, y: 300, w: 80, h: 80 }),
    ]);
    expect(hitTest(objs, { x: 160, y: 160 }, 1)?.id).toBe('b'); // overlap -> higher z
    expect(hitTest(objs, { x: 305, y: 305 }, 1)).toBeNull(); // ellipse corner is outside
    expect(hitTest(objs, { x: 20, y: 300 }, 1)).toBeNull(); // frame interior passes through
    expect(hitTest(objs, { x: 20, y: 10 }, 1)?.id).toBe('frame'); // frame header
  });
});

describe('resize', () => {
  it('moves origin for west/north handles and enforces a minimum', () => {
    expect(resizeRect({ x: 0, y: 0, w: 100, h: 100 }, 'nw', 20, 30)).toEqual({
      x: 20,
      y: 30,
      w: 80,
      h: 70,
    });
    expect(resizeRect({ x: 0, y: 0, w: 100, h: 100 }, 'se', -500, -500)).toEqual({
      x: 0,
      y: 0,
      w: 24,
      h: 24,
    });
    expect(resizeRect({ x: 0, y: 0, w: 100, h: 100 }, 'nw', 500, 0).x).toBe(76);
  });
  it('finds corner handles in screen-constant size', () => {
    expect(handleAt(o({ id: 'a' }), { x: 101, y: 99 }, 1)).toBe('se');
    expect(handleAt(o({ id: 'a' }), { x: 50, y: 50 }, 1)).toBeNull();
  });
});

describe('connectors', () => {
  it('routes edge-to-edge and reroutes when a shape moves', () => {
    const a = o({ id: 'a' });
    const b = o({ id: 'b', x: 300 });
    const c = o({ id: 'c', type: 'connector', from: 'a', to: 'b' });
    const r = route(c, new Map([a, b, c].map((x) => [x.id, x])));
    expect(r.a).toEqual({ x: 100, y: 50 });
    expect(r.b).toEqual({ x: 300, y: 50 });
    const moved = route(c, new Map([a, { ...b, y: 200 }, c].map((x) => [x.id, x])));
    expect(moved.b.y).toBeGreaterThan(50);
  });
  it('dangling endpoints fall back and are flagged, never throw', () => {
    const c = o({ id: 'c', type: 'connector', from: 'gone', to: 'a', x: 5, y: 6 });
    const r = route(c, new Map([o({ id: 'a' })].map((x) => [x.id, x])));
    expect(r.danglingFrom).toBe(true);
    expect(r.danglingTo).toBe(false);
    expect(r.a).toEqual({ x: 5, y: 6 });
  });
  it('clips ellipses on their boundary', () => {
    const e = o({ id: 'e', type: 'ellipse' });
    expect(clipToShape(e, { x: 250, y: 50 })).toEqual({ x: 100, y: 50 });
  });
});

describe('frames and text', () => {
  it('membership is by centre', () => {
    const f = o({ id: 'f', type: 'frame', w: 300, h: 300 });
    const inside = o({ id: 'i', x: 100, y: 100, w: 50, h: 50 });
    const out = o({ id: 'o', x: 400, y: 400 });
    expect(frameMembers(f, [f, inside, out])).toEqual(['i']);
  });
  it('wraps on words and breaks over-long words', () => {
    const m = (s: string) => s.length * 10;
    expect(wrapText(m, 'hello big world', 100)).toEqual(['hello big', 'world']);
    expect(wrapText(m, 'abcdefghijklmno', 50).every((l) => l.length <= 5)).toBe(true);
    expect(wrapText(m, 'a\nb', 100)).toEqual(['a', 'b']);
  });
});

describe('culling', () => {
  const obj = (over: Partial<Obj>): Obj => ({
    id: 'a',
    type: 'rect',
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    text: '',
    z: 1,
    ...over,
  });
  const view = visibleRect({ x: 0, y: 0, k: 1 }, 800, 600, 0);
  it('draws what overlaps the screen and skips the rest', () => {
    expect(onScreen(obj({ x: 790 }), new Map(), view)).toBe(true);
    expect(onScreen(obj({ x: 900 }), new Map(), view)).toBe(false);
  });
  it('keeps a connector that only crosses the screen', () => {
    const a = obj({ id: 'a', x: -500 });
    const b = obj({ id: 'b', x: 1500 });
    const line = obj({ id: 'c', type: 'connector', from: 'a', to: 'b', w: 0, h: 0 });
    const byId = new Map([a, b, line].map((o) => [o.id, o]));
    expect(onScreen(line, byId, view)).toBe(true);
  });
});
