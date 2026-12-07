// Solids. Every printable part here is a stack of flat-topped prisms, so it is described as
// layers [(shape, z0, z1), ...] and meshed from the outlines.

import { type Geom, type Ring, area, contains, manifold, unpinch } from "./geom";

export interface Layer { shape: Geom; z0: number; z1: number }

export interface Part {
  /** x, y, z per vertex */
  vertices: Float32Array;
  /** three vertex indices per triangle */
  triangles: Uint32Array;
  watertight: boolean;
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
}

function part(vertices: Float32Array, triangles: Uint32Array, watertight: boolean): Part {
  const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vertices.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (vertices[i + k] < min[k]) min[k] = vertices[i + k];
      if (vertices[i + k] > max[k]) max[k] = vertices[i + k];
    }
  }
  return { vertices, triangles, watertight, min, max, size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] };
}

interface Keyed { key: string; ring: Ring }

const bits = new Float32Array(2), words = new Uint32Array(bits.buffer);

/** Rings as they will be stored (single precision), minus points that land on their neighbour,
 *  rotated to start at their lowest-left point, so the same outline always produces the same key
 *  whichever layer it turns up in. */
function keyedRings(g: Geom): Keyed[] {
  const out: Keyed[] = [];
  for (const raw of g) {
    const r: Ring = [];
    for (const [x0, y0] of raw) {
      const x = Math.fround(x0), y = Math.fround(y0), last = r[r.length - 1];
      if (!last || last[0] !== x || last[1] !== y) r.push([x, y]);
    }
    while (r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1]) r.pop();
    if (r.length < 3) continue;
    let s = 0;
    for (let i = 1; i < r.length; i++) if (r[i][0] < r[s][0] || (r[i][0] === r[s][0] && r[i][1] < r[s][1])) s = i;
    const ring = [...r.slice(s), ...r.slice(0, s)];
    // two independent 32-bit hashes of every coordinate, plus the length: as good as the ring itself
    let h1 = 0x811c9dc5, h2 = 0x1b873593;
    for (const p of ring) {
      bits[0] = p[0]; bits[1] = p[1];
      h1 = Math.imul(h1 ^ words[0], 0x01000193); h1 = Math.imul(h1 ^ words[1], 0x01000193);
      h2 = Math.imul(h2 + words[0], 0xcc9e2d51) ^ (h2 >>> 15); h2 = Math.imul(h2 + words[1], 0xcc9e2d51) ^ (h2 >>> 13);
    }
    out.push({ key: `${ring.length}:${h1 >>> 0}:${h2 >>> 0}`, ring });
  }
  return out;
}

/** Mesh the stack without any 3D booleans. A ring that repeats from one layer to the next becomes
 *  one tall wall; rings that start or stop at a level outline the ledges and overhangs there,
 *  which get triangulated flat. Only right when neighbouring outlines are identical or don't
 *  touch, so the result is checked: null unless it is a closed solid of the expected volume. */
export function stackDirect(layers: Layer[]): Part | null {
  const M = manifold();
  const verts: number[] = [], tris: number[] = [];
  const blocks = new Map<string, number>();
  const block = (k: Keyed, z: number): number => {                // index of the ring's first vertex at height z
    const id = k.key + "@" + z;
    let at = blocks.get(id);
    if (at === undefined) {
      at = verts.length / 3;
      blocks.set(id, at);
      for (const [x, y] of k.ring) verts.push(x, y, z);
    }
    return at;
  };
  type Flat = { k: Keyed; reversed: boolean };
  const flat = (parts: Flat[], z: number, up: boolean): void => {
    if (!parts.length) return;
    const polys = parts.map(({ k, reversed }) => (reversed ? [...k.ring].reverse() : k.ring));
    const index: number[] = [];
    for (const { k, reversed } of parts) {
      const base = block(k, z), n = k.ring.length;
      for (let i = 0; i < n; i++) index.push(base + (reversed ? n - 1 - i : i));
    }
    for (const [a, b, c] of M.triangulate(polys)) {
      if (up) tris.push(index[a], index[b], index[c]);
      else tris.push(index[c], index[b], index[a]);
    }
  };
  const wall = (k: Keyed, za: number, zb: number): void => {
    const lo = block(k, za), hi = block(k, zb), n = k.ring.length;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      tris.push(lo + i, lo + j, hi + j, lo + i, hi + j, hi + i);
    }
  };

  const walls = new Map<string, { k: Keyed; from: number }>();
  let prev: Geom = [], volume = 0;
  const top = layers[layers.length - 1].z1;
  for (const { shape, z0, z1 } of [...layers, { shape: [] as Geom, z0: top, z1: top }]) {
    const cur = new Map(keyedRings(shape).map((k) => [k.key, k]));
    const gone = [...walls.values()].filter((w) => !cur.has(w.k.key));
    const fresh = [...cur.values()].filter((k) => !walls.has(k.key));
    const up: Flat[] = [], down: Flat[] = [];
    for (const { k } of gone) {                                    // the old ring edges a ledge, or an overhang covers it
      const swallowed = contains(shape, k.ring[0][0], k.ring[0][1]);
      (swallowed ? down : up).push({ k, reversed: swallowed });
    }
    for (const k of fresh) {                                       // the new ring stands on the old shape, or overhangs it
      const onTop = contains(prev, k.ring[0][0], k.ring[0][1]);
      (onTop ? up : down).push({ k, reversed: onTop });
    }
    flat(up, z0, true); flat(down, z0, false);
    for (const w of gone) { wall(w.k, w.from, z0); walls.delete(w.k.key); }
    for (const k of fresh) walls.set(k.key, { k, from: z0 });
    prev = shape; volume += area(shape) * (z1 - z0);
  }

  const vertices = Float32Array.from(verts), triangles = Uint32Array.from(tris);
  let ok = false;
  try {
    const mesh = new M.Mesh({ numProp: 3, vertProperties: vertices, triVerts: triangles });
    const solid = new M.Manifold(mesh);
    ok = solid.status() === "NoError" && !solid.isEmpty() && Math.abs(solid.volume() - volume) <= 2e-3 * volume;
    solid.delete();
  } catch {
    ok = false;
  }
  return ok ? part(vertices, triangles, true) : null;
}

/** The same stack as a 3D union of overlapping extrusions. Slow, takes anything. */
export function stackCsg(layers: Layer[]): Part {
  const M = manifold();
  const top = layers[layers.length - 1].z1;
  const slabs = layers.map(({ shape, z0, z1 }) => {
    const flatShape = new M.CrossSection(shape, "Positive");
    const raw = M.Manifold.extrude(flatShape, z1 - z0 + (z1 < top ? 1e-3 : 0));
    const moved = raw.translate(0, 0, z0);
    flatShape.delete(); raw.delete();
    return moved;
  });
  let solid = M.Manifold.union(slabs);
  slabs.forEach((s) => s.delete());
  const bodies = solid.decompose();
  if (bodies.length > 1) {                                         // drop boolean crumbs
    const real = bodies.filter((b) => b.numTri() > 50);
    solid.delete();
    solid = M.Manifold.compose(real);
  }
  bodies.forEach((b) => b.delete());
  const watertight = solid.status() === "NoError";
  const mesh = solid.getMesh();
  solid.delete();

  // weld in single precision, then drop what collapsed: zero-length edges and back-to-back fins
  const src = mesh.vertProperties, step = mesh.numProp, index = new Map<string, number>();
  const verts: number[] = [], remap = new Uint32Array(src.length / step);
  for (let i = 0; i < remap.length; i++) {
    const x = Math.fround(src[i * step]), y = Math.fround(src[i * step + 1]), z = Math.fround(src[i * step + 2]);
    const key = x + "," + y + "," + z;
    let at = index.get(key);
    if (at === undefined) { at = verts.length / 3; index.set(key, at); verts.push(x, y, z); }
    remap[i] = at;
  }
  const faces: [number, number, number][] = [], seen = new Map<string, number>();
  for (let i = 0; i < mesh.triVerts.length; i += 3) {
    const a = remap[mesh.triVerts[i]], b = remap[mesh.triVerts[i + 1]], c = remap[mesh.triVerts[i + 2]];
    if (a === b || b === c || a === c) continue;
    const key = [a, b, c].sort((p, q) => p - q).join(",");
    seen.set(key, (seen.get(key) ?? 0) + 1);
    faces.push([a, b, c]);
  }
  const kept = faces.filter(([a, b, c]) => seen.get([a, b, c].sort((p, q) => p - q).join(",")) === 1);
  return part(Float32Array.from(verts), Uint32Array.from(kept.flat()), watertight);
}

export function stack(layers: Layer[]): Part {
  const fixed = new Map<Geom, Geom>();                             // the same shape in two layers stays the same shape
  const tidy = (g: Geom): Geom => fixed.get(g) ?? (fixed.set(g, unpinch(g)), fixed.get(g)!);
  const real = layers.filter((l) => l.z1 > l.z0 && l.shape.length).map((l) => ({ ...l, shape: tidy(l.shape) }));
  let built: Part | null = null;
  try { built = stackDirect(real); } catch { built = null; }
  return built ?? stackCsg(real);
}

/** Which builder a stack ends up using. For tests and timing. */
export const usesFastPath = (layers: Layer[]): boolean =>
  stackDirect(layers.filter((l) => l.z1 > l.z0 && l.shape.length)) !== null;

/** Binary STL. */
export function toStl(p: Part, header = "ornament forge"): ArrayBuffer {
  const n = p.triangles.length / 3, buf = new ArrayBuffer(84 + 50 * n), view = new DataView(buf);
  for (let i = 0; i < 80; i++) view.setUint8(i, i < header.length ? header.charCodeAt(i) : 32);
  view.setUint32(80, n, true);
  const v = p.vertices;
  for (let t = 0, o = 84; t < n; t++, o += 50) {
    const a = p.triangles[3 * t] * 3, b = p.triangles[3 * t + 1] * 3, c = p.triangles[3 * t + 2] * 3;
    const ux = v[b] - v[a], uy = v[b + 1] - v[a + 1], uz = v[b + 2] - v[a + 2];
    const wx = v[c] - v[a], wy = v[c + 1] - v[a + 1], wz = v[c + 2] - v[a + 2];
    let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const len = Math.max(Math.hypot(nx, ny, nz), 1e-20);
    nx /= len; ny /= len; nz /= len;
    view.setFloat32(o, nx, true); view.setFloat32(o + 4, ny, true); view.setFloat32(o + 8, nz, true);
    [a, b, c].forEach((i, k) => {
      view.setFloat32(o + 12 + 12 * k, v[i], true);
      view.setFloat32(o + 16 + 12 * k, v[i + 1], true);
      view.setFloat32(o + 20 + 12 * k, v[i + 2], true);
    });
  }
  return buf;
}
