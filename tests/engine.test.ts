import Module from "manifold-3d";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULTS, findDrawings, forge, toSvg } from "../src/engine/forge";
import * as G from "../src/engine/geom";
import { stack, stackCsg, stackDirect, toStl } from "../src/engine/mesh";
import * as R from "../src/engine/raster";
import { maskToRings, ringArea } from "../src/engine/trace";

beforeAll(async () => {
  const m = await Module();
  m.setup();
  G.useManifold(m);
});

/** Paint a round brush along a line. */
function stroke(m: R.Mask, x0: number, y0: number, x1: number, y1: number, r: number): void {
  const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0)) + 1;
  for (let k = 0; k <= n; k++) {
    const cx = x0 + ((x1 - x0) * k) / n, cy = y0 + ((y1 - y0) * k) / n;
    for (let y = Math.floor(cy - r); y <= cy + r; y++) {
      for (let x = Math.floor(cx - r); x <= cx + r; x++) {
        if (x >= 0 && y >= 0 && x < m.w && y < m.h && (x - cx) ** 2 + (y - cy) ** 2 <= r * r) m.data[y * m.w + x] = 1;
      }
    }
  }
}

/** A round face: circle outline, two eyes, a mouth. */
function face(size = 400, line = 5): R.Mask {
  const m = R.mask(size, size), c = size / 2, rad = size * 0.42;
  for (let i = 0; i < 360; i++) {
    const a = (i * Math.PI) / 180, b = ((i + 1) * Math.PI) / 180;
    stroke(m, c + rad * Math.cos(a), c + rad * Math.sin(a), c + rad * Math.cos(b), c + rad * Math.sin(b), line);
  }
  stroke(m, c - size * 0.15, c - size * 0.1, c - size * 0.15, c - size * 0.05, line);
  stroke(m, c + size * 0.15, c - size * 0.1, c + size * 0.15, c - size * 0.05, line);
  stroke(m, c - size * 0.15, c + size * 0.15, c + size * 0.15, c + size * 0.15, line);
  return m;
}

function square(size: number, x0: number, y0: number, x1: number, y1: number): R.Mask {
  const m = R.mask(size, size);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) m.data[y * size + x] = 1;
  return m;
}

describe("raster", () => {
  it("dilates and erodes by a round brush", () => {
    const dot = square(41, 20, 20, 21, 21);
    const grown = R.dilate(dot, 5);
    expect(R.count(grown)).toBe(97);                       // every pixel within sqrt(r*r + r) of the dot
    expect(grown.data[20 * 41 + 25]).toBe(1);
    expect(grown.data[20 * 41 + 26]).toBe(0);
    expect(R.count(R.erode(grown, 5))).toBe(1);
  });

  it("fills everything the outside can't reach", () => {
    const ring = square(30, 5, 5, 25, 25);
    for (let y = 8; y < 22; y++) for (let x = 8; x < 22; x++) ring.data[y * 30 + x] = 0;
    expect(R.count(R.fillOutside(ring))).toBe(400);
  });

  it("labels blobs, diagonal neighbours included", () => {
    const m = R.mask(10, 10);
    m.data[0] = m.data[11] = 1;                            // touching at a corner: one blob
    m.data[55] = 1;
    const { blobs } = R.components(m);
    expect(blobs.map((b) => b.area).filter(Boolean).sort()).toEqual([1, 2]);
  });

  it("measures the pen width", () => {
    const m = R.mask(200, 60);
    stroke(m, 20, 30, 180, 30, 4);
    expect(R.strokeWidth(m)).toBeGreaterThan(7);
    expect(R.strokeWidth(m)).toBeLessThan(10);
  });

  it("reads ink from pixels: dark is ink, transparent is paper", () => {
    const rgba = new Uint8ClampedArray(20 * 20 * 4).fill(255);
    for (let y = 5; y < 15; y++) for (let x = 5; x < 15; x++) rgba.set([10, 10, 10, 255], (y * 20 + x) * 4);
    for (let x = 0; x < 20; x++) rgba.set([0, 0, 0, 0], x * 4);          // a clear black row
    const ink = R.inkFromRgba(rgba, 20, 20, 128);
    expect(R.count(ink)).toBeGreaterThan(80);
    expect(R.count(ink)).toBeLessThanOrEqual(100);
  });
});

describe("trace", () => {
  it("outlines a square with the right area, counter-clockwise", () => {
    const rings = maskToRings(square(40, 10, 10, 30, 30), 0.5, 0);
    expect(rings).toHaveLength(1);
    expect(ringArea(rings[0])).toBeGreaterThan(95);
    expect(ringArea(rings[0])).toBeLessThanOrEqual(100);
  });

  it("gives holes the opposite winding", () => {
    const m = square(40, 5, 5, 35, 35);
    for (let y = 15; y < 25; y++) for (let x = 15; x < 25; x++) m.data[y * 40 + x] = 0;
    const areas = maskToRings(m, 1, 0).map(ringArea).sort((a, b) => a - b);
    expect(areas).toHaveLength(2);
    expect(areas[0]).toBeLessThan(0);
    expect(areas[1]).toBeGreaterThan(0);
  });
});

describe("geom", () => {
  it("offsets and subtracts", () => {
    const sq = G.box(0, 0, 10, 10);
    expect(G.area(sq)).toBeCloseTo(100, 6);
    expect(G.area(G.buffer(sq, 1))).toBeCloseTo(100 + 40 + Math.PI, 1);
    expect(G.area(G.buffer(sq, -1))).toBeCloseTo(64, 6);
    expect(G.area(G.difference(sq, G.box(2, 2, 4, 4)))).toBeCloseTo(96, 6);
    expect(G.buffer(sq, -6)).toHaveLength(0);
  });

  it("finds the widest spot and the tightest circle around", () => {
    const bar = G.box(0, 0, 30, 10);
    expect(G.inscribedCircle(bar).r).toBeCloseTo(5, 1);
    expect(G.boundingCircle(bar).r).toBeCloseTo(Math.hypot(15, 5), 3);
  });
});

describe("mesh", () => {
  const layers = () => [
    { shape: G.box(0, 0, 20, 10), z0: 0, z1: 2 },
    { shape: G.difference(G.box(2, 2, 18, 8), G.circle(10, 5, 2, 32)), z0: 2, z1: 5 },
  ];
  const volume = (20 * 10) * 2 + (16 * 6 - G.area(G.circle(10, 5, 2, 32))) * 3;

  it("builds a closed solid straight from the outlines", () => {
    const p = stackDirect(layers());
    expect(p).not.toBeNull();
    expect(p!.watertight).toBe(true);
    expect(p!.size).toEqual([20, 10, 5]);
    expect(meshVolume(p!)).toBeCloseTo(volume, 2);
  });

  it("agrees with the boolean fallback", () => {
    expect(Math.abs(meshVolume(stackCsg(layers())) - volume)).toBeLessThan(0.5);
  });

  it("writes binary STL", () => {
    const p = stack(layers()), stl = toStl(p);
    expect(stl.byteLength).toBe(84 + 50 * (p.triangles.length / 3));
    expect(new DataView(stl).getUint32(80, true)).toBe(p.triangles.length / 3);
  });
});

function meshVolume(p: { vertices: Float32Array; triangles: Uint32Array }): number {
  let v = 0;
  const { vertices: a, triangles: t } = p;
  for (let i = 0; i < t.length; i += 3) {
    const [p0, p1, p2] = [t[i] * 3, t[i + 1] * 3, t[i + 2] * 3];
    v += a[p0] * (a[p1 + 1] * a[p2 + 2] - a[p1 + 2] * a[p2 + 1])
       - a[p0 + 1] * (a[p1] * a[p2 + 2] - a[p1 + 2] * a[p2])
       + a[p0 + 2] * (a[p1] * a[p2 + 1] - a[p1 + 1] * a[p2]);
  }
  return v / 6;
}

describe("forge", () => {
  it("turns a drawing into a cutter and a plunger at the asked size", () => {
    const o = forge(face(), "face", DEFAULTS);
    expect(Math.max(...o.firedMm)).toBeCloseTo(70, 0);
    expect(o.greenMm[0]).toBeCloseTo(o.firedMm[0] / 0.88, 1);
    expect(o.cutter.watertight && o.plunger.watertight).toBe(true);
    expect(o.cutter.size[2]).toBeCloseTo(15, 3);
    expect(o.plunger.size[0]).toBeLessThan(o.cutter.size[0]);
    expect(o.hole).not.toBeNull();
    expect(o.warnings).toEqual([]);
    expect(o.report).toContain("watertight=yes");
    expect(o.renders[0].rgba.length).toBe(o.renders[0].w * o.renders[0].h * 4);
    expect(toSvg(o.outline)).toMatch(/^<svg[^>]*mm/);
  });

  it("thickens lines that are too fine for clay", () => {
    const o = forge(face(400, 1.2), "fine", DEFAULTS);
    expect(o.fixes.some((f) => f.startsWith("lines thickened"))).toBe(true);
    expect(o.lineMm).toBeGreaterThanOrEqual(1);
  });

  it("only warns when asked not to fix", () => {
    const o = forge(face(400, 1.2), "fine", { ...DEFAULTS, noAutofix: true });
    expect(o.fixes).toEqual([]);
    expect(o.warnings.length).toBeGreaterThan(0);
  });

  it("honours fit, shrink and no hole", () => {
    const o = forge(face(), "face", { ...DEFAULTS, size: 50, fit: "width", shrink: 0.2, hole: 0 });
    expect(o.firedMm[0]).toBeCloseTo(50, 0);
    expect(o.greenMm[0]).toBeCloseTo(o.firedMm[0] / 0.8, 1);
    expect(o.hole).toBeNull();
  });

  it("splits a sheet in reading order", () => {
    const sheet = R.mask(1300, 900), put = (m: R.Mask, ox: number, oy: number): void => {
      for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) if (m.data[y * m.w + x]) sheet.data[(y + oy) * 1300 + x + ox] = 1;
    };
    put(face(300), 900, 40);        // top right
    put(face(400), 30, 20);         // top left
    put(face(350), 450, 500);       // bottom
    sheet.data[880 * 1300 + 20] = 1;                                    // a speck
    const found = findDrawings(sheet, 0.015 * 1300, 0.08);
    expect(found).toHaveLength(3);
    const [left, right, below] = found.map((m) => m.w);
    expect(left).toBeGreaterThan(below);
    expect(below).toBeGreaterThan(right);
  });
});
