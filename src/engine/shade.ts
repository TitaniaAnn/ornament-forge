// The "what will it look like fired" pictures: a height map lit from the upper left.

import { type Bounds, type Geom, bounds, buffer, circle } from "./geom";
import { type Field, type Mask, blur, mask, sqDist, toField } from "./raster";

export interface Picture { w: number; h: number; rgba: Uint8ClampedArray }

const LIGHT = ((v: number[]) => v.map((x) => x / Math.hypot(...v)))([-0.45, 0.55, 0.7]);
const BISQUE = [0.86, 0.79, 0.69], WASH = [0.18, 0.13, 0.11], PAPER = [0.95, 0.94, 0.92];

/** Fill a shape into a mask at `res` pixels per mm. Row 0 is the top of the box. */
export function rasterize(g: Geom, res: number, b: Bounds, h: number): Mask {
  const w = Math.floor((b[2] - b[0]) * res) + 1, out = mask(w, h);
  const rows: number[][] = Array.from({ length: h }, () => []);
  for (const r of g) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      let x0 = (r[j][0] - b[0]) * res, y0 = h - 1 - (r[j][1] - b[1]) * res;
      let x1 = (r[i][0] - b[0]) * res, y1 = h - 1 - (r[i][1] - b[1]) * res;
      if (y0 === y1) continue;
      if (y0 > y1) [x0, y0, x1, y1] = [x1, y1, x0, y0];
      const slope = (x1 - x0) / (y1 - y0);
      for (let y = Math.max(0, Math.ceil(y0)); y < y1 && y < h; y++) rows[y].push(x0 + (y - y0) * slope);
    }
  }
  for (let y = 0; y < h; y++) {
    const xs = rows[y].sort((a, c) => a - c);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const from = Math.max(0, Math.ceil(xs[k])), to = Math.min(w - 1, Math.floor(xs[k + 1]));
      for (let x = from; x <= to; x++) out.data[y * w + x] = 1;
    }
  }
  return out;
}

function shadeFrom(height: Field, res: number): Float32Array {
  const { w, h, data } = height, out = new Float32Array(w * h);
  const at = (x: number, y: number): number => data[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))] * res;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const gx = (at(x + 1, y) - at(x - 1, y)) / 2, gy = (at(x, y + 1) - at(x, y - 1)) / 2;
      const s = (-LIGHT[0] * gx + LIGHT[1] * gy + LIGHT[2]) / Math.sqrt(gx * gx + gy * gy + 1);
      out[y * w + x] = Math.min(1, Math.max(0, s));
    }
  }
  return out;
}

export interface OrnamentLook { slab: number; shrink: number; reliefDepth: number }

/** The fired ornament from above: [bisque, underglaze wash under clear glaze]. */
export function renderOrnament(outline: Geom, relief: Geom, hole: [number, number] | null, holeD: number,
                               a: OrnamentLook, res = 10): [Picture, Picture] {
  const b = bounds(buffer(outline, 4));
  const h = Math.floor((b[3] - b[1]) * res) + 1;
  const sil = rasterize(outline, res, b, h), w = sil.w;
  if (hole) {
    const punched = rasterize(circle(hole[0], hole[1], holeD / 2, 192), res, b, h);
    for (let i = 0; i < sil.data.length; i++) if (punched.data[i]) sil.data[i] = 0;
  }
  // soft, rounded slab edge and grooves
  const d2 = sqDist(sil, 0);
  const grooves = blur(toField(rasterize(relief, res, b, h)), res * 0.18).data;
  const height = new Float32Array(w * h);
  for (let i = 0; i < height.length; i++) {
    const edge = Math.sqrt(Math.min(1, Math.sqrt(d2[i]) / (1.2 * res)));
    height[i] = a.slab * (1 - a.shrink) * edge - a.reliefDepth * (1 - a.shrink) * grooves[i] * sil.data[i];
  }
  const shade = shadeFrom(blur({ w, h, data: height }, res * 0.08), res);
  // drop shadow
  const moved = new Float32Array(w * h), sx = Math.floor(1.2 * res), sy = Math.floor(1.5 * res);
  for (let y = sy; y < h; y++) for (let x = sx; x < w; x++) moved[y * w + x] = sil.data[(y - sy) * w + x - sx];
  const shadow = blur({ w, h, data: moved }, res * 1.2).data;
  const cover = blur(toField(sil), 0.6).data;

  const look = (glazed: boolean): Picture => {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const s = shade[i], lit = 0.35 + 0.75 * s, bg = 1 - 0.25 * shadow[i], m = Math.min(1, cover[i]);
      const g = glazed ? Math.min(1, grooves[i] * 1.4) : 0, dark = 0.6 + 0.5 * s, sheen = glazed ? 0.06 * s ** 8 : 0;
      for (let c = 0; c < 3; c++) {
        let col = BISQUE[c] * lit;
        if (glazed) col = (col + (WASH[c] * dark - col) * g) * 0.92 + sheen;   // wash in the grooves, clear-glaze sheen
        const paper = PAPER[c] * bg;
        rgba[4 * i + c] = (paper + (col - paper) * m) * 255 + 0.5;
      }
      rgba[4 * i + 3] = 255;
    }
    return { w, h, rgba };
  };
  return [look(false), look(true)];
}
