// Flat shapes. A Geom is a list of rings in millimetres: shells counter-clockwise, holes
// clockwise, nothing overlapping. Offsets and booleans go through Manifold's CrossSection
// (Clipper2 compiled to WebAssembly); everything else is plain arithmetic on the rings.

import type { CrossSection, ManifoldToplevel } from "manifold-3d";
import { type Pt, type Ring, ringArea, simplifyRing } from "./trace";

export type { Pt, Ring };
export type Geom = Ring[];
export type Bounds = [minx: number, miny: number, maxx: number, maxy: number];

let M: ManifoldToplevel;

/** Hand over the loaded Manifold module once, before anything else here is called. */
export function useManifold(module: ManifoldToplevel): void { M = module; }
export const manifold = (): ManifoldToplevel => M;

const cs = (g: Geom): CrossSection => new M.CrossSection(g, "Positive");

function take(c: CrossSection): Geom {
  const g = c.toPolygons() as Geom;
  c.delete();
  return g.filter((r) => r.length >= 3);
}

/** Tidy raw rings (overlaps, self-touching corners) into a proper Geom. */
export const clean = (rings: Ring[]): Geom => (rings.length ? take(cs(rings)) : []);

/** Grow (or shrink, for negative d) with rounded corners. `segments` is per full circle. */
export function buffer(g: Geom, d: number, segments = 32): Geom {
  if (!g.length) return [];
  if (d === 0) return g;
  const a = cs(g), out = take(a.offset(d, "Round", 2, segments));
  a.delete();
  return out;
}

function boolean(a: Geom, b: Geom, op: "add" | "subtract" | "intersect"): Geom {
  const ca = cs(a), cb = cs(b);
  const out = take(op === "add" ? ca.add(cb) : op === "subtract" ? ca.subtract(cb) : ca.intersect(cb));
  ca.delete(); cb.delete();
  return out;
}

export const difference = (a: Geom, b: Geom): Geom => (a.length && b.length ? boolean(a, b, "subtract") : a);
export const intersection = (a: Geom, b: Geom): Geom => (a.length && b.length ? boolean(a, b, "intersect") : []);
export const union = (...gs: Geom[]): Geom => clean(gs.flat());

/** Drop the corners a straight line can stand in for (to within eps). */
export const simplify = (g: Geom, eps: number): Geom => clean(g.map((r) => simplifyRing(r, eps)).filter((r) => r.length >= 3));

export function hull(g: Geom): Geom {
  if (!g.length) return [];
  const a = cs(g), out = take(a.hull());
  a.delete();
  return out;
}

/** True when two corners of the outline sit on the same spot once stored in single precision,
 *  as they do where an offset pinches a shape down to a point. */
export function pinched(g: Geom): boolean {
  let n = 0;
  for (const r of g) n += r.length;
  let size = 16;
  while (size < 2 * n) size *= 2;
  // open-addressed set of the single-precision bit patterns of (x, y)
  const table = new Uint32Array(2 * size), used = new Uint8Array(size), f = new Float32Array(2), u = new Uint32Array(f.buffer);
  for (const r of g) {
    let lx = -1, ly = -1, first = true;
    for (const p of r) {
      f[0] = p[0]; f[1] = p[1];
      const x = u[0], y = u[1];
      if (!first && x === lx && y === ly) continue;                // a very short edge, not a pinch
      first = false; lx = x; ly = y;
      let i = (Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca6b)) & (size - 1);
      while (used[i]) {
        if (table[2 * i] === x && table[2 * i + 1] === y) return true;
        i = (i + 1) & (size - 1);
      }
      used[i] = 1; table[2 * i] = x; table[2 * i + 1] = y;
    }
  }
  return false;
}

/** Shave a couple of microns off until no two corners coincide. A printer can't tell, and a
 *  mesh whose walls only meet along a line confuses slicers. */
export function unpinch(g: Geom): Geom {
  for (let i = 0; i < 4 && pinched(g); i++) g = buffer(g, -0.002);
  return g;
}

/** Round off anything narrower than 2r. */
export function opening(g: Geom, r: number, segments = 32): Geom {
  if (!g.length) return [];
  const a = cs(g), b = a.offset(-r, "Round", 2, segments), out = take(b.offset(r, "Round", 2, segments));
  a.delete(); b.delete();
  return out;
}

/** The band between g and g grown by w: a wall of width w around the shape. */
export function band(g: Geom, w: number, eps: number, segments = 32): Geom {
  const a = cs(g), b = a.offset(w, "Round", 2, segments), c = b.simplify(eps), out = take(c.subtract(a));
  a.delete(); b.delete(); c.delete();
  return out;
}

export const area = (g: Geom): number => g.reduce((s, r) => s + ringArea(r), 0);

export function bounds(g: Geom): Bounds {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (const r of g) {
    for (const [x, y] of r) {
      if (x < minx) minx = x;
      if (x > maxx) maxx = x;
      if (y < miny) miny = y;
      if (y > maxy) maxy = y;
    }
  }
  return [minx, miny, maxx, maxy];
}

export const translate = (g: Geom, dx: number, dy: number): Geom =>
  g.map((r) => r.map(([x, y]): Pt => [x + dx, y + dy]));

/** Scale about the origin. A negative factor mirrors, and the rings are re-wound to match. */
export function scale(g: Geom, sx: number, sy: number): Geom {
  const flip = sx * sy < 0;
  return g.map((r) => {
    const s = r.map(([x, y]): Pt => [x * sx, y * sy]);
    return flip ? s.reverse() : s;
  });
}

export function circle(cx: number, cy: number, r: number, segments: number): Geom {
  const ring: Ring = [];
  for (let i = 0; i < segments; i++) {
    const t = (2 * Math.PI * i) / segments;
    ring.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]);
  }
  return [ring];
}

export const box = (minx: number, miny: number, maxx: number, maxy: number): Geom =>
  [[[minx, miny], [maxx, miny], [maxx, maxy], [minx, maxy]]];

function inRing(r: Ring, x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function contains(g: Geom, x: number, y: number): boolean {
  let inside = false;
  for (const r of g) if (inRing(r, x, y)) inside = !inside;
  return inside;
}

/** Split into separate pieces, each a shell with its own holes. */
export function pieces(g: Geom): Geom[] {
  const shells = g.filter((r) => ringArea(r) > 0).map((r) => ({ ring: r, area: ringArea(r), rings: [r] }));
  for (const hole of g) {
    if (ringArea(hole) > 0) continue;
    let home: (typeof shells)[number] | undefined;
    for (const s of shells) {
      if (inRing(s.ring, hole[0][0], hole[0][1]) && (!home || s.area < home.area)) home = s;
    }
    home?.rings.push(hole);
  }
  return shells.map((s) => s.rings);
}

/** The same shape with every hole filled in. */
export const solid = (g: Geom): Geom => clean(g.filter((r) => ringArea(r) > 0));

export function centroid(g: Geom): Pt {
  let a = 0, cx = 0, cy = 0;
  for (const r of g) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const f = r[j][0] * r[i][1] - r[i][0] * r[j][1];
      a += f; cx += (r[j][0] + r[i][0]) * f; cy += (r[j][1] + r[i][1]) * f;
    }
  }
  return a ? [cx / (3 * a), cy / (3 * a)] : [0, 0];
}

/** Bits of g that an opening of this width removes: the places too thin for clay. */
export function thinSpots(g: Geom, width: number): Geom[] {
  return pieces(difference(g, opening(g, width / 2))).filter((p) => area(p) > width * width * 0.15);
}

function distToEdges(g: Geom, x: number, y: number): number {
  let best = Infinity;
  for (const r of g) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [ax, ay] = r[j], [bx, by] = r[i];
      const ux = bx - ax, uy = by - ay, len2 = ux * ux + uy * uy;
      const t = len2 ? Math.max(0, Math.min(1, ((x - ax) * ux + (y - ay) * uy) / len2)) : 0;
      const d = (x - ax - t * ux) ** 2 + (y - ay - t * uy) ** 2;
      if (d < best) best = d;
    }
  }
  return Math.sqrt(best);
}

/** Centre and radius of the largest circle that fits inside g (to within `precision`). */
export function inscribedCircle(g: Geom, precision = 0.02): { x: number; y: number; r: number } {
  const [minx, miny, maxx, maxy] = bounds(g);
  const signed = (x: number, y: number): number => (contains(g, x, y) ? 1 : -1) * distToEdges(g, x, y);
  interface Cell { x: number; y: number; half: number; d: number; max: number }
  const cell = (x: number, y: number, half: number): Cell => {
    const d = signed(x, y);
    return { x, y, half, d, max: d + half * Math.SQRT2 };
  };
  const size = Math.min(maxx - minx, maxy - miny);
  if (!(size > 0)) return { x: minx, y: miny, r: 0 };
  let queue: Cell[] = [];
  for (let x = minx; x < maxx; x += size) for (let y = miny; y < maxy; y += size) queue.push(cell(x + size / 2, y + size / 2, size / 2));
  let best = cell(...centroid(g), 0);
  while (queue.length) {
    queue.sort((a, b) => a.max - b.max);
    const c = queue.pop()!;
    if (c.d > best.d) best = c;
    if (c.max - best.d <= precision) { queue = queue.filter((q) => q.max - best.d > precision); continue; }
    const h = c.half / 2;
    queue.push(cell(c.x - h, c.y - h, h), cell(c.x + h, c.y - h, h), cell(c.x - h, c.y + h, h), cell(c.x + h, c.y + h, h));
  }
  return { x: best.x, y: best.y, r: Math.max(0, best.d) };
}

/** Smallest circle around every point of g. */
export function boundingCircle(g: Geom): { x: number; y: number; r: number } {
  const pts = hull(g).flat();
  type C = { x: number; y: number; r: number };
  const has = (c: C, p: Pt): boolean => Math.hypot(p[0] - c.x, p[1] - c.y) <= c.r + 1e-9;
  const two = (a: Pt, b: Pt): C => ({ x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, r: Math.hypot(a[0] - b[0], a[1] - b[1]) / 2 });
  const three = (a: Pt, b: Pt, c: Pt): C => {
    const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
    if (Math.abs(d) < 1e-12) return [two(a, b), two(a, c), two(b, c)].sort((p, q) => q.r - p.r)[0];
    const a2 = a[0] ** 2 + a[1] ** 2, b2 = b[0] ** 2 + b[1] ** 2, c2 = c[0] ** 2 + c[1] ** 2;
    const x = (a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d;
    const y = (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d;
    return { x, y, r: Math.hypot(a[0] - x, a[1] - y) };
  };
  let c: C = { x: 0, y: 0, r: -1 };
  for (let i = 0; i < pts.length; i++) {
    if (c.r >= 0 && has(c, pts[i])) continue;
    c = { x: pts[i][0], y: pts[i][1], r: 0 };
    for (let j = 0; j < i; j++) {
      if (has(c, pts[j])) continue;
      c = two(pts[i], pts[j]);
      for (let k = 0; k < j; k++) if (!has(c, pts[k])) c = three(pts[i], pts[j], pts[k]);
    }
  }
  return c;
}
