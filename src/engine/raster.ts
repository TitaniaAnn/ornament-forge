// Binary-image tools: everything the pipeline does to pixels before it turns them into outlines.
// A Mask is a w x h grid of 0/1 bytes, row by row from the top.

export interface Mask { w: number; h: number; data: Uint8Array }
export interface Field { w: number; h: number; data: Float32Array }

export const mask = (w: number, h: number): Mask => ({ w, h, data: new Uint8Array(w * h) });

export function count(m: Mask): number {
  let n = 0;
  for (let i = 0; i < m.data.length; i++) n += m.data[i];
  return n;
}

/** Bounding box of the set pixels, or null when the mask is empty. */
export function bbox(m: Mask): { x0: number; y0: number; x1: number; y1: number } | null {
  let x0 = m.w, y0 = m.h, x1 = -1, y1 = -1;
  for (let y = 0; y < m.h; y++) {
    const row = y * m.w;
    for (let x = 0; x < m.w; x++) {
      if (m.data[row + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x0, y0, x1, y1 };
}

export function pad(m: Mask, p: number): Mask {
  const out = mask(m.w + 2 * p, m.h + 2 * p);
  for (let y = 0; y < m.h; y++) out.data.set(m.data.subarray(y * m.w, (y + 1) * m.w), (y + p) * out.w + p);
  return out;
}

export function crop(m: Mask, x: number, y: number, w: number, h: number): Mask {
  const out = mask(w, h);
  for (let j = 0; j < h; j++) out.data.set(m.data.subarray((y + j) * m.w + x, (y + j) * m.w + x + w), j * w);
  return out;
}

const INF = 1e20;

/** One pass of the Felzenszwalb-Huttenlocher squared distance transform along a line. */
function edt1d(f: Float64Array, n: number, d: Float64Array, v: Int32Array, z: Float64Array): void {
  let k = 0;
  v[0] = 0; z[0] = -INF; z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s: number;
    for (;;) {
      const p = v[k];
      s = (f[q] + q * q - (f[p] + p * p)) / (2 * q - 2 * p);
      if (s > z[k]) break;
      k--;
    }
    k++; v[k] = q; z[k] = s; z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const p = v[k];
    d[q] = (q - p) * (q - p) + f[p];
  }
}

/** Exact squared distance from every pixel to the nearest pixel whose value equals `target`. */
export function sqDist(m: Mask, target: 0 | 1): Float32Array {
  const { w, h } = m, n = Math.max(w, h);
  const out = new Float32Array(w * h);
  const f = new Float64Array(n), d = new Float64Array(n), z = new Float64Array(n + 1), v = new Int32Array(n);
  const tmp = new Float64Array(w * h);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = m.data[y * w + x] === target ? 0 : INF;
    edt1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) tmp[y * w + x] = d[y];
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = tmp[y * w + x];
    edt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) out[y * w + x] = d[x];
  }
  return out;
}

/** Radius of the round brush for a size given in pixels: whole pixels, at least one. */
export const brush = (r: number): number => Math.max(1, Math.round(r));

// A disk of radius R reaches the pixels within about R + 1/2 of its centre.
const reach = (R: number): number => R * R + R;

export function dilate(m: Mask, r: number): Mask {
  const lim = reach(brush(r)), d = sqDist(m, 1), out = mask(m.w, m.h);
  for (let i = 0; i < d.length; i++) out.data[i] = d[i] <= lim ? 1 : 0;
  return out;
}

export function erode(m: Mask, r: number): Mask {
  const lim = reach(brush(r)), d = sqDist(m, 0), out = mask(m.w, m.h);
  for (let i = 0; i < d.length; i++) out.data[i] = d[i] > lim ? 1 : 0;
  return out;
}

export const open = (m: Mask, r: number): Mask => dilate(erode(m, r), r);
export const close = (m: Mask, r: number): Mask => erode(dilate(m, r), r);

/** Everything that can't be reached from the top-left corner through unset pixels: the drawing
 *  with its insides filled. The mask needs an empty margin (see pad). */
export function fillOutside(m: Mask): Mask {
  const { w, h } = m, out = mask(w, h);
  out.data.fill(1);
  const stack = new Int32Array(w * h);
  let top = 0;
  if (!m.data[0]) { stack[top++] = 0; out.data[0] = 0; }
  while (top) {
    const i = stack[--top], x = i % w;
    const visit = (j: number): void => {
      if (out.data[j] && !m.data[j]) { out.data[j] = 0; stack[top++] = j; }
    };
    if (x > 0) visit(i - 1);
    if (x < w - 1) visit(i + 1);
    if (i >= w) visit(i - w);
    if (i < w * (h - 1)) visit(i + w);
  }
  return out;
}

export interface Blob { area: number; x: number; y: number; w: number; h: number }

/** Label connected groups of set pixels (touching corners count). Labels start at 1; blobs[0] is unused. */
export function components(m: Mask): { labels: Int32Array; blobs: Blob[] } {
  const { w, h } = m, labels = new Int32Array(w * h), blobs: Blob[] = [{ area: 0, x: 0, y: 0, w: 0, h: 0 }];
  const stack = new Int32Array(w * h);
  for (let start = 0; start < w * h; start++) {
    if (!m.data[start] || labels[start]) continue;
    const id = blobs.length;
    let top = 0, area = 0, x0 = w, y0 = h, x1 = 0, y1 = 0;
    stack[top++] = start; labels[start] = id;
    while (top) {
      const i = stack[--top], x = i % w, y = (i - x) / w;
      area++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const j = yy * w + xx;
          if (m.data[j] && !labels[j]) { labels[j] = id; stack[top++] = j; }
        }
      }
    }
    blobs.push({ area, x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 });
  }
  return { labels, blobs };
}

/** Typical line width in pixels: twice the median depth along the middle of the strokes. */
export function strokeWidth(ink: Mask): number {
  const { w, h } = ink, d2 = sqDist(ink, 0), ridge: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = d2[y * w + x];
      if (v <= 1) continue;
      let peak = true;
      for (let dy = -1; dy <= 1 && peak; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx >= 0 && xx < w && yy >= 0 && yy < h && d2[yy * w + xx] > v) { peak = false; break; }
        }
      }
      if (peak) ridge.push(Math.sqrt(v));
    }
  }
  if (!ridge.length) return 2;
  ridge.sort((a, b) => a - b);
  const mid = ridge.length >> 1;
  return 2 * (ridge.length % 2 ? ridge[mid] : (ridge[mid - 1] + ridge[mid]) / 2);
}

function boxBlur(src: Float32Array, dst: Float32Array, w: number, h: number, r: number, vertical: boolean): void {
  const n = vertical ? h : w, lines = vertical ? w : h, step = vertical ? w : 1, scale = 1 / (2 * r + 1);
  for (let l = 0; l < lines; l++) {
    const base = vertical ? l : l * w;
    const at = (i: number): number => src[base + Math.min(n - 1, Math.max(0, i)) * step];
    let sum = 0;
    for (let i = -r; i <= r; i++) sum += at(i);
    for (let i = 0; i < n; i++) {
      dst[base + i * step] = sum * scale;
      sum += at(i + r + 1) - at(i - r);
    }
  }
}

/** Gaussian blur, edges repeated. Wide blurs are done as three box blurs, which is within a
 *  percent or so of the real thing and takes the same time whatever the width. */
export function blur(f: Field, sigma: number): Field {
  const { w, h } = f;
  if (sigma >= 2.5) {
    // box widths whose three passes add up to the wanted variance
    const ideal = Math.sqrt((12 * sigma * sigma) / 3 + 1);
    let lo = Math.floor(ideal);
    if (lo % 2 === 0) lo--;
    const m = Math.round((12 * sigma * sigma - 3 * lo * lo - 12 * lo - 9) / (-4 * lo - 4));
    let a = Float32Array.from(f.data), b = new Float32Array(w * h);
    for (let pass = 0; pass < 3; pass++) {
      const r = ((pass < m ? lo : lo + 2) - 1) / 2;
      boxBlur(a, b, w, h, r, false);
      boxBlur(b, a, w, h, r, true);
    }
    return { w, h, data: a };
  }
  const r = Math.max(1, Math.ceil(sigma * 4));
  const k = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) sum += k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma));
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h), src = f.data;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let s = 0;
      const lo = x - r;
      if (lo >= 0 && x + r < w) for (let i = 0; i <= 2 * r; i++) s += k[i] * src[row + lo + i];
      else for (let i = -r; i <= r; i++) s += k[i + r] * src[row + Math.min(w - 1, Math.max(0, x + i))];
      tmp[row + x] = s;
    }
  }
  for (let y = 0; y < h; y++) {                                    // a whole row at a time, tap by tap
    const row = y * w;
    for (let i = -r; i <= r; i++) {
      const from = Math.min(h - 1, Math.max(0, y + i)) * w, ki = k[i + r];
      for (let x = 0; x < w; x++) out[row + x] += ki * tmp[from + x];
    }
  }
  return { w, h, data: out };
}

export function toField(m: Mask): Field {
  return { w: m.w, h: m.h, data: Float32Array.from(m.data) };
}

/** Dark pixels of an RGBA image (as a canvas gives it), transparent counted as white, scan
 *  noise dropped, with a 4 pixel empty margin. */
export function inkFromRgba(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number, threshold: number): Mask {
  const m = mask(w, h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const grey = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    const a = rgba[p + 3];
    m.data[i] = (grey * a + 255 * (255 - a)) / 255 < threshold ? 1 : 0;
  }
  return pad(open(m, 1), 4);
}

/** Grow any part of the mask narrower than minPx up to roughly minPx. Returns how many parts grew. */
export function thickenThin(m: Mask, minPx: number): { mask: Mask; count: number } {
  const r = minPx / 2, opened = open(m, r), thin = mask(m.w, m.h);
  for (let i = 0; i < thin.data.length; i++) thin.data[i] = m.data[i] & (1 - opened.data[i]);
  const { labels, blobs } = components(thin);
  // a corner trimmed by the opening is small and stubby; a leg or tail is long
  const good = blobs.map((b, i) => i > 0 && b.area > 0.35 * minPx * minPx && Math.max(b.w, b.h) > 0.9 * minPx);
  const n = good.filter(Boolean).length;
  if (!n) return { mask: m, count: 0 };
  const keep = mask(m.w, m.h);
  for (let i = 0; i < keep.data.length; i++) keep.data[i] = good[labels[i]] ? 1 : 0;
  const grown = dilate(keep, r * 0.75);
  for (let i = 0; i < grown.data.length; i++) grown.data[i] |= m.data[i];
  return { mask: close(grown, r * 0.5), count: n };
}
