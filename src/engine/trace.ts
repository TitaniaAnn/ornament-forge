// Mask -> outlines. Walks the edges between set and unset pixels, so the rings are exactly the
// boundary of the shape, then drops the points a straight line can stand in for.

import type { Mask } from "./raster";

export type Pt = [number, number];
export type Ring = Pt[];

// directions on screen (y down): east, south, west, north
const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];

/** Closed boundary loops in pixel coordinates (a pixel covers x..x+1, y..y+1). Every loop keeps
 *  the shape on the same side, so shells and holes come out with opposite winding. */
export function traceLoops(m: Mask): Ring[] {
  const { w, h, data } = m, vw = w + 1;
  const at = (x: number, y: number): number => (x >= 0 && y >= 0 && x < w && y < h ? data[y * w + x] : 0);
  // one bit per direction an edge leaves each corner in; the upper four bits mark edges already walked
  const out = new Uint8Array(vw * (h + 1));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!data[y * w + x]) continue;
      if (!at(x, y - 1)) out[y * vw + x] |= 1;                    // top side, heading east
      if (!at(x + 1, y)) out[y * vw + x + 1] |= 2;                // right side, heading south
      if (!at(x, y + 1)) out[(y + 1) * vw + x + 1] |= 4;          // bottom side, heading west
      if (!at(x - 1, y)) out[(y + 1) * vw + x] |= 8;              // left side, heading north
    }
  }
  const loops: Ring[] = [];
  for (let v0 = 0; v0 < out.length; v0++) {
    for (let d0 = 0; d0 < 4; d0++) {
      if (!(out[v0] & (1 << d0)) || out[v0] & (16 << d0)) continue;
      const ring: Ring = [];
      let v = v0, d = d0;
      do {
        out[v] |= 16 << d;
        const x = v % vw, y = (v - x) / vw;
        // the middle of each pixel side: a staircase along a slanted line becomes a straight run,
        // and outlines that meet at a pixel corner no longer share a point
        ring.push([x + DX[d] / 2, y + DY[d] / 2]);
        v = (y + DY[d]) * vw + x + DX[d];
        // where two pixels meet only at a corner, turn towards the pixel being walked around, so
        // the two stay separate outlines instead of one that crosses itself
        const bits = out[v];
        for (const turn of [1, 0, 3]) {
          const nd = (d + turn) % 4;
          if (bits & (1 << nd)) { d = nd; break; }
        }
      } while (v !== v0 || d !== d0);
      loops.push(ring);
    }
  }
  return loops;
}

/** Douglas-Peucker on a closed ring: keeps every point further than eps from the simplified line. */
export function simplifyRing(ring: Ring, eps: number): Ring {
  const n = ring.length;
  if (n < 4) return ring;
  // anchor on two points that are certainly corners: the first, and the one furthest from it
  let far = 0, best = -1;
  for (let i = 1; i < n; i++) {
    const dx = ring[i][0] - ring[0][0], dy = ring[i][1] - ring[0][1], d = dx * dx + dy * dy;
    if (d > best) { best = d; far = i; }
  }
  const keep = new Uint8Array(n + 1);
  keep[0] = keep[far] = keep[n] = 1;
  const p = (i: number): Pt => ring[i % n];
  const stack: number[] = [0, far, far, n];
  const e2 = eps * eps;
  while (stack.length) {
    const b = stack.pop()!, a = stack.pop()!;
    if (b - a < 2) continue;
    const [ax, ay] = p(a), [bx, by] = p(b);
    const ux = bx - ax, uy = by - ay, len2 = ux * ux + uy * uy;
    let worst = -1, at = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = p(i);
      let d: number;
      if (len2 === 0) d = (px - ax) ** 2 + (py - ay) ** 2;
      else {
        const t = Math.max(0, Math.min(1, ((px - ax) * ux + (py - ay) * uy) / len2));
        d = (px - ax - t * ux) ** 2 + (py - ay - t * uy) ** 2;
      }
      if (d > worst) { worst = d; at = i; }
    }
    if (worst > e2) { keep[at] = 1; stack.push(a, at, at, b); }
  }
  const outRing: Ring = [];
  for (let i = 0; i < n; i++) if (keep[i]) outRing.push(ring[i]);
  return outRing;
}

export function ringArea(r: Ring): number {
  let a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += r[j][0] * r[i][1] - r[i][0] * r[j][1];
  return a / 2;
}

/** Outlines of a mask in millimetres, y up, shells counter-clockwise and holes clockwise. */
export function maskToRings(m: Mask, mmPerPx: number, eps = 0.6): Ring[] {
  const rings: Ring[] = [];
  for (const loop of traceLoops(m)) {
    const s = simplifyRing(loop, eps);
    if (s.length < 3) continue;
    // the walk keeps the shape on its right; reversed, shells run counter-clockwise on paper
    rings.push(s.reverse().map(([x, y]): Pt => [x * mmPerPx, (m.h - y) * mmPerPx]));
  }
  return rings;
}
